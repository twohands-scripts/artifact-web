'use strict';

const path = require('path');
const crypto = require('crypto');
const { readFile } = require('fs/promises');
const { S3Client, ListObjectsV2Command, HeadObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');


const internals = {
    s3: new S3Client({ region: 'us-west-2' }),
    Bucket: 'artifact.x-aws.twohandsgames.com',
    awsS3Url: 'https://s3.us-west-2.amazonaws.com',
    prefixes: ['archives/', 'paks/'],   // 페이지에 노출하는 경로만 조회한다. (latest/jenkinsBackup 등 제외)
    indexKey: 'index.html',
    hashMetaKey: 'content-hash',
    interval: 10000,
    concurrency: 8,
    lastHash: null,
    list: new Map(),
    meta: new Map()
};

function runCommand(Command, params) {

    return internals.s3.send(new Command(Object.assign({ Bucket: internals.Bucket }, params)));
}

function pick(obj, keys) {

    const res = {};
    for (const k of keys) {
        if (obj[k] !== undefined) {
            res[k] = obj[k];
        }
    }

    return res;
}

// <script> 안에 넣는 JSON: 값에 '</script>' 가 있어도 페이지가 깨지지 않도록 '<' 를 이스케이프한다.
function toScriptJson(value) {

    return JSON.stringify(value).replace(/</g, '\\u003c');
}

async function listObjects() {

    let keys = [];
    for (const Prefix of internals.prefixes) {
        let next;
        do {

            const res = await runCommand(ListObjectsV2Command, { Prefix, ContinuationToken: next });
            next = res.IsTruncated ? res.NextContinuationToken : undefined;
            keys = keys.concat((res.Contents || []).filter((r) => {

                if (r.Size < 1) {
                    return false;
                }

                if (r.StorageClass !== 'STANDARD') {
                    return false;
                }

                if (r.Key.indexOf('Info.plist') > -1 || r.Key.indexOf('index.html') > -1) {
                    return false;
                }

                return true;
            }));

        } while (next);
    }

    keys.sort((l, r) => { return l.LastModified - r.LastModified });

    return keys;
}

function sleep(time) {

    return new Promise((resolve) => {

        setTimeout(resolve, time);
    });
}

function cleanup() {

    for (const key of internals.meta.keys()) {
        if (!internals.list.has(key)) {
            internals.meta.delete(key);
        }
    }
}

async function fetchMeta(r) {

    const { Metadata } = await runCommand(HeadObjectCommand, { Key: r.Key });
    if (!Metadata.project) {
        if (r.Key.indexOf('champs') > 0) {
            Metadata.project = 'Champs';
        }
        else if (r.Key.indexOf('golf') > 0) {
            Metadata.project = 'Golf';
        }
    }

    if (!Metadata.store) {
        Metadata.store = Metadata.platform === 'iOS' ? 'AppStore' : 'PlayStore';
    }

    return Object.assign(Metadata, { ETag: r.ETag });
}

// items 를 최대 limit 개씩 동시에 처리한다.
async function eachLimit(items, limit, fn) {

    let index = 0;
    const worker = async () => {

        while (index < items.length) {
            await fn(items[index++]);
        }
    };

    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function refresh(list) {

    const champsApksList = [];
    const golfApksList = [];
    const archiveApksList = [];

    // 새로 생겼거나 ETag 가 바뀐 오브젝트만 메타데이터를 다시 읽는다.
    const changed = list.filter((r) => internals.meta.get(r.Key)?.ETag !== r.ETag);
    await eachLimit(changed, internals.concurrency, async (r) => {

        try {
            internals.meta.set(r.Key, await fetchMeta(r));
        }
        catch (error) {
            console.log(`headObject failed - ${r.Key}: ${error.name || error.message}`);
        }
    });

    internals.list.clear();

    for (const r of list) {
        const meta = internals.meta.get(r.Key);
        if (!meta || meta.ETag !== r.ETag) {
            continue;
        }

        const type = r.Key.split('/');
        const info = pick(Object.assign(r, meta), [
            'project', 'platform', 'buildnumber', 'server', 'servicearea',
            'store', 'name', 'version', 'LastModified', 'Size', 'StorageClass'
        ]);

        info.link = `${internals.awsS3Url}/${internals.Bucket}/${r.Key}`;
        info.name = path.basename(r.Key);
        info.ext = path.extname(info.name);
        info.store = meta.store;

        if (type[0]) {
            if (type[0] === 'archives') {
                archiveApksList.push(info);
            }
            else if (type[0] === 'paks') {
                if (info.platform === 'iOS' && info.ext === '.ipa') {
                    info.link = `itms-services://?action=download-manifest&url=${internals.awsS3Url}/${internals.Bucket}/paks`;
                    if (info.project === 'Golf') {
                        info.link += `/${info.project.toLowerCase()}/${info.server}/ios/Info.plist`;
                    }
                    else {
                        if (info.project === 'Champs_Org') {
                            info.link += `/champs/${info.server}/ios/Info.plist`;
                        }
                        else {
                            info.link += `/${info.project.toLowerCase()}/${info.server}/ios/${info.servicearea}-Info.plist`;
                        }
                    }
                }

                if (type[1] === 'champs') {
                    champsApksList.push(info);
                }
                else if (type[1] === 'golf') {
                    golfApksList.push(info);
                }
            }
        }

        internals.list.set(r.Key, r);
    }

    cleanup();

    return { champsApksList, golfApksList, archiveApksList };
}

// bookmark.js 를 수정하면 재시작 없이 다음 주기에 반영되도록 require 캐시를 비우고 다시 읽는다.
function loadBookmark() {

    const file = require.resolve('./template/bookmark');
    delete require.cache[file];
    return require(file);
}

// 업로드된 index.html 의 메타데이터에서 마지막 내용 해시를 읽는다. (재시작 시 불필요한 업로드 방지)
async function loadLastHash() {

    try {
        const { Metadata } = await runCommand(HeadObjectCommand, { Key: internals.indexKey });
        return Metadata[internals.hashMetaKey] || null;
    }
    catch (error) {
        console.log(`failed to load last hash - ${error.name || error.message}`);
        return null;
    }
}

async function update() {

    const list = await listObjects();
    const res = await refresh(list);
    const values = {
        bookmark: `const bookmark = ${toScriptJson(loadBookmark())};`,
        champsApksList: `const champsApksList = ${toScriptJson(res.champsApksList)};`,
        golfApksList: `const golfApksList = ${toScriptJson(res.golfApksList)};`,
        archiveApksList: `const archiveApksList = ${toScriptJson(res.archiveApksList)};`
    };

    // 치환 문자열의 '$&' 같은 패턴이 해석되지 않도록 함수로 치환한다.
    let contents = await readFile(path.join(__dirname, 'template', 'index.html'), { encoding: 'utf-8' });
    for (const [name, value] of Object.entries(values)) {
        contents = contents.replace(`{{${name}}}`, () => value);
    }

    // Last Update 시각을 넣기 전의 내용으로 비교해야 변경 여부를 알 수 있다.
    const hash = crypto.createHash('md5').update(contents).digest('hex');
    if (hash === internals.lastHash) {
        return;
    }

    contents = contents.replace('{{last-updated}}', () => new Date().toISOString());

    await runCommand(PutObjectCommand, {
        Body: contents,
        Key: internals.indexKey,
        ContentType: 'text/html',
        CacheControl: 'no-cache,no-store',
        Metadata: { [internals.hashMetaKey]: hash }
    });

    internals.lastHash = hash;
    console.log(`refresh completed - ${list.length} objects, hash: ${hash}`);
}

async function main() {

    internals.lastHash = await loadLastHash();

    while (1) {

        await sleep(internals.interval);

        try {
            await update();
        }
        catch (error) {
            // 일시적인 S3 / 네트워크 오류로 프로세스가 종료되지 않도록 다음 주기에 다시 시도한다.
            console.log(`refresh failed - ${error.name || 'Error'}: ${error.message}`);
        }
    }
}

main();

// cSpell: ignore buildnumber servicearea androidstore
