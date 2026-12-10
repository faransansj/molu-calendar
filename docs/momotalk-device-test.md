# MomoTalk 실기기 검증

`test/momotalk-devices`는 실기기 비교를 위한 고정 기준선이다. 새 실험은 여기서 분기하고, 기준선을 올릴 때는 기존 결과와 커밋을 함께 기록한다. 운영 배포 브랜치가 아니다.

## 휴대폰에서 접근할 HTTPS 환경

1. PC와 기기를 같은 신뢰할 수 있는 테스트 LAN에 연결한다. 테스트 전용 체크아웃에서 `git switch test/momotalk-devices` 후 `nix develop`, `pnpm install --frozen-lockfile`, `pnpm build`를 실행한다. `git rev-parse HEAD`를 기록하고 `LAN_IP`를 PC의 테스트 인터페이스 주소로 설정한다.
2. 테스트 PC의 **LAN IP가 SAN에 포함된**, 테스트 기기가 신뢰하는 인증서를 준비한다. 예: mkcert가 있는 PC에서 `mkcert -cert-file /tmp/molu-cert.pem -key-file /tmp/molu-key.pem "$LAN_IP"`. 휴대폰에는 `mkcert -CAROOT` 안의 **rootCA.pem만** 테스트용으로 설치한다. iOS는 인증서 신뢰 설정에서 전체 신뢰도 켠다. CA 개인키와 서버 개인키는 전송하거나 커밋하지 않는다.
3. 아래에서 `LAN_IP`는 PC의 실제 테스트 인터페이스 주소로 설정한다. 운영 자격증명이 없는 체크아웃에서 로컬 D1/R2로만 실행한다. 공용망에 노출하거나 `--remote` 또는 `deploy`를 쓰지 않는다.

```sh
# 새 체크아웃에 한해: 운영 데이터 없이 로컬 달력 초기화
mkdir -p .calendar
printf '%s\n' '{"publication":null,"overrides":[]}' > .calendar/null.json
SITE_URL="https://$LAN_IP:8787" pnpm calendar:init --local \
  --feed public/data/events.json --published .calendar/null.json

pnpm preview --ip "$LAN_IP" --port 8787 --local-protocol https \
  --https-key-path /tmp/molu-key.pem --https-cert-path /tmp/molu-cert.pem \
  --inspector-ip 127.0.0.1
```

4. 휴대폰에서 `https://<LAN_IP>:8787`을 **인증서 경고 없이** 연다. PC에서 같은 주소를 `curl --cacert "$(mkcert -CAROOT)/rootCA.pem" -I`로 확인한다. HTML의 COOP `same-origin`과 COEP `credentialless`, WASM의 `application/wasm`을 확인한다. HTTP LAN 주소나 인증서 오류 무시는 유효한 GPU 검증이 아니다. 포트·주소·프로필을 바꾸면 모델 캐시도 달라진다.

## 동일한 순서로 확인할 항목

- iPhone Safari 일반 탭부터, 그다음 같은 Galaxy에서 Chrome과 삼성 인터넷을 각각 검사한다. 사설 탭은 별도 결과로 기록한다. 모바일 데이터 대신 Wi-Fi를 사용하고 모델 다운로드 크기와 저장 여유를 확인한다.
- 설정을 열고 선택된 모델과 다운로드 전 네트워크 요청을 확인한다. 사용할 GPU가 없으면 CPU 모델이어야 하고 설정을 여는 것만으로 모델 GET이 없어야 한다. CPU 경로는 작은 Qwen으로 먼저 캐시를 검증한 뒤 기억 품질은 Mi:dm으로 따로 측정한다.
- 모델 받기 → 준비됨 → 아로나 방에서 인사 → 첫 답장 저장. 첫 다운로드와 준비, 전송→첫 텍스트, 전송→완료 시간을 구분한다.
- 같은 주소를 새로고침하고 두 번째 답장을 받는다. LAN 프리뷰는 접근 가능하게 두고 모델 호스트만 차단하거나 네트워크 로그에서 모델 GET 0건을 확인한다. 페이지 전체 오프라인 로드를 요구하는 테스트가 아니다.
- 빈 방에서 과거 부탁을 묻고, 오늘 알려 준 사실을 다시 묻고, 어제 기록이 없을 때 어제 대화를 묻는다. 원문을 보관한다. 없는 기억 거절과 실제 사실 회상을 별개로 채점한다.
- 생성 도중 중단하고 재시도한다. 질문은 한 번만 남고 완료 답장만 한 번 저장돼야 한다. 탭 숨김·복귀도 별도로 확인한다. 끝으로 모델 파일만 삭제한 뒤 이전 대화가 남고 재다운로드 없이 새 생성은 되지 않는지 확인한다.

기록: 커밋 / 기종·OS·브라우저 버전 / 일반·사설 / 모델·CPU 또는 GPU / 각 단계 성공·실패·미검증 / 위 시간 / 캐시 재사용 근거 / 질문·답변 / 오류 메시지. 개인 채팅·토큰·전체 HAR는 올리지 않는다. 종료 후 프리뷰를 끄고 테스트용 신뢰 인증서를 기기에서 제거한다.
