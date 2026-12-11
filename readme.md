# artifact-web
- S3 Bucket에 Apk와 심볼들을 사내에서 편하게 다운로드 할 수 있는 도구가 필요했다.

## S3 설정
1. 버킷 생성
1. s3browser upload
1. 버킷 > 속성 > 정적 웹 사이트 호스팅 설정

## Bucket / 권한 / 버킷 정책
- index.html과 빌드 결과물은 ACL이 소유자 전용(private)으로 올라간다. 사내 접근은 아래 정책의 `Principal: "*"` + `aws:SourceIp` 구문으로만 허용되므로, 이 구문이 빠지면 전부 AccessDenied가 된다.
- 객체 ACL에 `public-read`를 주지 않는다. IP 제한 없이 인터넷 전체에 공개된다.
- **주의**: Billing > Data Exports(CUR)의 대상 버킷으로 이 버킷을 지정하면 콘솔이 기존 버킷 정책을 Data Exports 구문 하나로 덮어쓴다. (2026-12-10 장애 원인) 정책을 바꾼 뒤에는 아래 4개 구문이 모두 남아 있는지 확인한다.
```
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "",
            "Effect": "Allow",
            "Principal": {
                "AWS": "arn:aws:iam::819661239830:root"
            },
            "Action": "s3:*",
            "Resource": [
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com",
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com/*"
            ]
        },
        {
            "Sid": "",
            "Effect": "Allow",
            "Principal": {
                "AWS": "arn:aws:iam::118174476859:root"
            },
            "Action": "s3:*",
            "Resource": [
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com",
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com/*"
            ]
        },
        {
            "Sid": "",
            "Effect": "Allow",
            "Principal": "*",
            "Action": "s3:*",
            "Resource": "arn:aws:s3:::artifact.x-aws.twohandsgames.com/*",
            "Condition": {
                "IpAddress": {
                    "aws:SourceIp": [ ACL ]
                }
            }
        },
        {
            "Sid": "EnableAWSDataExportsToWriteToS3AndCheckPolicy",
            "Effect": "Allow",
            "Principal": {
                "Service": [
                    "billingreports.amazonaws.com",
                    "bcm-data-exports.amazonaws.com"
                ]
            },
            "Action": [
                "s3:PutObject",
                "s3:GetBucketPolicy"
            ],
            "Resource": [
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com",
                "arn:aws:s3:::artifact.x-aws.twohandsgames.com/*"
            ],
            "Condition": {
                "StringLike": {
                    "aws:SourceAccount": "819661239830",
                    "aws:SourceArn": [
                        "arn:aws:cur:us-east-1:819661239830:definition/*",
                        "arn:aws:bcm-data-exports:us-east-1:819661239830:export/*"
                    ]
                }
            }
        }
    ]
}
```

## 실행
- Node.js 20 이상 (`@aws-sdk/client-s3` v3 요구사항)
- `npm install` 후 `node index.js`

## index.html 갱신
- `index.js`가 10초마다 `archives/`, `paks/` 경로만 조회해 페이지를 만들고, **내용이 바뀐 경우에만** 업로드한다.
- 비교 기준은 `Last Update` 시각을 넣기 전 내용의 MD5이며, 업로드할 때 `x-amz-meta-content-hash`에 저장해 재시작 후에도 이어서 비교한다.
- 조회 중 S3 / 네트워크 오류가 나면 로그만 남기고 다음 주기에 다시 시도한다.
- 메타데이터(headObject)는 새로 생기거나 바뀐 오브젝트만 8개씩 병렬로 읽는다.

## 템플릿
- `template/index.html`: 화면. `{{bookmark}}`, `{{champsApksList}}`, `{{golfApksList}}`, `{{archiveApksList}}`, `{{last-updated}}`(ISO 시각)를 `index.js`가 치환한다. 외부 의존성은 Pretendard 폰트 CSS(jsDelivr)뿐이다.
- `template/bookmark.js`: 바로가기 목록. `group`이 같은 항목끼리 묶여 처음 나온 순서대로 표시된다. 수정하면 재시작 없이 다음 주기에 반영된다.
- 기본 탭은 바로가기다. 주소 뒤에 `#links`, `#latest`, `#archive`를 붙이면 해당 탭이 바로 열린다. 아카이브에서 `/` 키를 누르면 검색창으로 이동한다.
- 버킷의 `img/ci.png`를 로고로 사용한다. (`js/moment` 는 더 이상 쓰지 않는다)

## Bucket / 권한 / CORS
1. 사용자 정의의 Metadata를 추가할 경우 ExposeHeaders에 정의해야 정보를 불러 올 수 있음.
```
[
    {
        "AllowedHeaders": [
            "*"
        ],
        "AllowedMethods": [
            "HEAD",
            "GET"
        ],
        "AllowedOrigins": [
            "*"
        ],
        "ExposeHeaders": [
            "x-amz-meta-project",
            "x-amz-meta-version",
            "x-amz-meta-server",
            "x-amz-meta-platform"
        ]
    }
]
```