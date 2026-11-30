# YT Downloader

지금 보고 있는 YouTube 영상을 버튼 한 번으로 PC에 저장하는 Chrome 확장 프로그램입니다.

YouTube는 영상 주소를 암호화하기 때문에 확장 프로그램만으로는 안정적으로 받을 수 없습니다.
그래서 확장 프로그램(UI)과 내 PC에서 도는 작은 도우미(yt-dlp)를 Chrome의 Native Messaging으로 연결했습니다.

```
Chrome 팝업 ──▶ background.js ──(Native Messaging)──▶ host/yt_host.py (yt-dlp + ffmpeg + deno) ──▶ 다운로드 폴더
```

## 설치 (Windows, 한 번만)

1. **`install.bat` 더블클릭.** `host\.venv`에 yt-dlp·ffmpeg·deno를 설치하고 Chrome에 도우미를 등록합니다(관리자 권한 필요 없음, Python 3.10 이상 필요).
2. Chrome에서 `chrome://extensions`를 열고 오른쪽 위 **개발자 모드**를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다** → 이 폴더의 `extension` 폴더를 선택합니다.
4. 툴바의 퍼즐 아이콘에서 YT Downloader를 고정(📌)하면 편합니다.

확장 ID는 `jhonnkljlleciafgjmlopfalfcjfhakd`로 고정되어 있어서 폴더를 옮겨도 다시 설정할 필요가 없습니다. 폴더를 옮겼다면 `install.bat`만 다시 실행하세요.

## 사용법

1. YouTube 영상(일반 영상, Shorts, YouTube Music 모두 가능) 페이지에서 확장 아이콘을 누릅니다.
2. 화질을 고르고 **다운로드**를 누릅니다.
   - **최고 화질**: 가능한 가장 높은 해상도(4K 등). 1080p를 넘으면 VP9/AV1 코덱이라 `.mkv`로 저장될 수 있습니다.
   - **1080p / 720p / 480p / 360p**: 해당 해상도 이하에서 가장 좋은 화질. 대부분 H.264 `.mp4`로 저장됩니다.
   - **MP3**: 192kbps MP3로 변환합니다. **M4A (원음)**: 변환 없이 원본 AAC 오디오를 저장합니다.
3. 팝업을 닫아도 다운로드는 계속됩니다. 끝나면 알림이 뜨고, 알림을 누르면 탐색기에서 파일을 보여줍니다.

저장 위치는 기본적으로 **다운로드** 폴더이며, 팝업 아래쪽 **변경**에서 바꿀 수 있습니다.

## 멤버십·Premium 콘텐츠: "내 계정으로 받기"

기본으로 켜져 있습니다. 켜져 있으면 Chrome에 로그인된 YouTube 세션(쿠키)을 다운로드할 때 도우미에게 넘겨서, 내 계정으로 볼 수 있는 영상을 그대로 받을 수 있습니다.

| 콘텐츠 | 가능 여부 |
|---|---|
| 일반 영상, Shorts | ✅ (계정 없이도 됨) |
| 채널 멤버십 전용 영상 | ✅ 해당 채널 멤버인 계정으로 로그인되어 있으면 |
| YouTube Premium 고비트레이트(1080p Premium) | ✅ Premium 계정이면 자동으로 우선 선택. 완료된 항목에 `Premium` 배지가 붙습니다 |
| YouTube Music Premium 256kbps 오디오 | ✅ `music.youtube.com`에서 열고 M4A 선택 |
| 연령 제한 영상, 볼 권한이 있는 비공개 영상 | ✅ 로그인되어 있으면 |
| 구매·대여한 영화/TV, Primetime 채널 | ❌ DRM으로 보호되어 있어 받을 수 없습니다 |

- 쿠키는 내 PC 안에서만 쓰입니다. 다운로드마다 임시 파일로 만들어 yt-dlp에 넘기고, 끝나면 바로 지웁니다. 외부로 보내지 않습니다.
- yt-dlp 측 안내에 따르면 계정 쿠키로 아주 많이 받으면 YouTube가 계정에 제한을 걸 수 있습니다. 일반 영상만 받을 때는 이 옵션을 꺼도 됩니다.

## 업데이트

YouTube가 바뀌면 yt-dlp도 자주 업데이트됩니다. 다운로드가 갑자기 실패하면 팝업 아래쪽 **yt-dlp 업데이트**를 누르거나 `install.bat`을 다시 실행하세요.

## 문제 해결

- **"연결 안 됨" / "설치되어 있지 않습니다"**: `install.bat`을 실행했는지 확인하세요. 그래도 안 되면 Chrome을 완전히 종료했다가 다시 여세요.
- **"봇 확인을 요구합니다"**: Chrome에서 YouTube에 로그인한 뒤 "내 계정으로 받기"를 켜세요.
- **그 밖의 오류**: `host\host.log`에 yt-dlp의 상세 기록이 남습니다.

## 제거

`uninstall.bat`을 실행하면 Chrome 등록과 `host\.venv`가 지워집니다(받은 영상은 그대로 둡니다). 확장 프로그램은 `chrome://extensions`에서 삭제하세요.

## 파일 구성

```
extension/   Chrome 확장 (manifest.json, background.js, popup.*, icons/)
host/        yt_host.py (도우미), run_host.bat, com.ytdownloader.host.json
install.bat / install.ps1, uninstall.bat / uninstall.ps1
```

## 참고

개인 용도로 만든 프로그램입니다. YouTube 서비스 약관은 YouTube가 제공하는 기능 외의 다운로드를 허용하지 않습니다. 직접 만든 영상, 다운로드가 허락된 영상(크리에이티브 커먼즈 등), 개인 소장용으로만 사용하고 받은 파일을 다시 배포하지 마세요. 이런 정책 때문에 Chrome 웹 스토어에는 올릴 수 없고, 개발자 모드로 로드해서 사용합니다.
