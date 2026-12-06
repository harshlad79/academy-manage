# SQLite PRD 구현·검증 감사 및 잔여 작업 원장 (2026-12-01 KST)

## 1. 기준과 판정 방법

- 감사 대상: harshlad79/academy-manage, feat/chat-agent-makeup-delete-scope-20261120.
- 기준 제품 HEAD: 649acdaae3eb41bc2d6a75e69ae575d7d1976e0c. macos-main 지정 worktree에서 조사 시작 및 시험 배치별 clean 상태 확인.
- 권위: docs/PRD.md §§1–14, docs/inferred-decisions-log.md 전체, 승인된 설계서의 관련 절, 실제 SQLite 구현 및 라우트/시험, 선행 Goal 커밋 계보. 과거 상태 문서는 현재 제품 상태의 증명이 아니다.
- SQLite는 SIMULATION_MODE=sqlite의 로컬 제품 경로이다. 운영 MongoDB/Better Auth와 실제 외부 서비스는 이 감사의 실행 대상이 아니다.
- A = 구현·검증 완료(현행 로컬 수락 시험 범위); B = 구현됐으나 검증 부족; C = 구현 미완료(일부 구현의 구체적 누락 포함); D = 사용자 결정 필요; E = 외부 연동 필요; F = 명시적 범위 제외.
- A는 모든 가능한 입력·실제 브라우저·운영 검증 완료라는 뜻이 아니다. B의 소스상 우려는 실패 시험으로 재현된 결함과 구별한다. 검색 부재만으로 C를 부여하지 않는다.
- PRD 요구사항별로 복합 요구를 분리했다. 행 수로 제품 완성률을 산출하지 않는다. 아래 작업 ID는 이 감사의 추적용이며 신규 요구 승인이나 권한 확대가 아니다.
- 파일 경로 약칭: 아래 표의 SQLite 함수는 src/lib/simulation/sqlite.ts, sqlite-_ 시험은 src/lib/server/sqlite-_.test.ts, routes는 src/routes/ 아래를 뜻한다. 이들은 현재 저장소 기준 상대 경로이다.

## 2. 현행 실행 증거

| 실행                          | 파일 |    시험 | Dev MCP request ID                              |
| ----------------------------- | ---: | ------: | ----------------------------------------------- |
| SQLite 전용 정렬 목록 첫 14개 |   14 |   97/97 | 10dd2699-9b8c-4560-8753-ca6f1052d147            |
| SQLite 전용 나머지            |   13 |   99/99 | 7225d632-d300-434f-aced-a61095f632e8            |
| 그 외 추적 시험/스펙 첫 20개  |   20 | 124/124 | 1ee6a0ec-6917-4909-8593-eef25d761747            |
| 그 외 나머지                  |   19 | 117/117 | 61c47fec-8c3b-42dd-9f33-6b1ff836fdbf            |
| 합계                          |   66 | 437/437 | Experience 6270874d-466f-4be8-a3d6-f153cc188424 |

실행은 git ls-files로 얻은 src/**/\*.test.ts 및 src/**/\*.spec.ts 중 SQLite 전용 27개와 그 외 39개를 비중복 분할하여 Vitest run --maxWorkers=6 --reporter=dot으로 수행했다. SQLite 전용 196건, 나머지 241건. 기존 모의 Mongo 거부 시험의 의도된 로그와 Node DEP0205 경고는 남아 있다. npm run check: 0 errors, 0 warnings, exit 0 (f6415393-9d37-4587-a85b-47251a2281ee; Experience 6628d4a4-d1bd-444c-b81b-af1e3155db22).

현재 HEAD에서 전체 추적 시험을 실행했으나 신규 실패 재현용 테스트를 작성하지 않았다. 실제 브라우저, 외부 계정, 실제 발송/은행, 전체 build/전체 lint 및 독립 리뷰는 이번 문서 전용 회차에서 미실행. docs/current-status.md의 과거 152건 및 review_blocked는 현행 결과와 구분한다.

## 3. PRD 요구사항별 추적표

| ID / 근거                   | 요구                                                  | 상태 | 실제 구현·시험·잔여 연결                                                                                                                                                                                                                                             |
| --------------------------- | ----------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P01 §1                      | 다중 학원 및 로컬 데이터 영속화                       | A    | simulation-mode.ts, sqlite.ts, active-academy.ts; sqlite-academy-switch 및 각 scope 시험.                                                                                                                                                                            |
| P02 §2                      | SvelteKit/TypeScript/DB 제품 구조                     | A    | 기존 라우트·SQLite 분기, package.json; 현재 타입 검사 통과. MongoDB/Better Auth 운영 전환은 E01.                                                                                                                                                                     |
| P03 §3                      | 서울 기준 일자, 원화 수납·정산                        | A    | src/lib/server/date-seoul.ts, 수납/출결/보강/정산; date-seoul, manual-payment, sqlite-attendance-scope, sqlite-makeup-scope.                                                                                                                                         |
| P04 §3                      | 모든 사용자 표시 시각의 서울 시간 준수                | C    | C03 상담 목록/상세와 문의 목록의 ISO 절단 교정 완료. 다른 화면의 해당 여부는 미검증.                                                                                                                                                                                 |
| P05 §§4–5                   | 로컬 고정 역할 인증·세션·학원 연결                    | A    | src/lib/server/auth.ts, hooks.server.ts, active-academy.ts; auth, rbac, sqlite-academy-switch.                                                                                                                                                                       |
| P06 §§4–5                   | 실제 인증, 소셜 제공자, 로그인/약관 연결              | E    | auth.ts, auth-social.ts, terms-gate.ts, routes/auth/sign-in 및 auth/accept-terms; SQLite 강제 mock. E01; 약관 내용 D09.                                                                                                                                              |
| P07 §§6.1–6.2               | 역할·멤버십·학원 전환                                 | A    | active-academy.ts, rbac.ts, hooks.server.ts, Navigation.svelte; sqlite-academy-switch, rbac, active-academy. 구체적인 플랫폼 예외 B01(R10 완료)/B02(R11 완료)/B07(R14 완료).                                                                                         |
| P08 §§6.1–6.2               | 학원 단위 학생 CRUD                                   | A    | routes/students 및 sqlite-student-scope, 637466d.                                                                                                                                                                                                                    |
| P09 §§6.1–6.2               | 강사 CRUD                                             | A    | routes/teachers 및 sqlite-teacher-scope, 786bd6d.                                                                                                                                                                                                                    |
| P10 §§6.1–6.2               | 클래스 CRUD·강사 배정                                 | A    | routes/courses 및 sqlite-course-scope, 8b7c25d.                                                                                                                                                                                                                      |
| P11 §§6.1–6.2               | 수강 등록·종료·이력 보호                              | A    | routes/enrollments 및 sqlite-enrollment-scope, 531661b. 과거 cascade 제안은 현행 보호 계약으로 대체.                                                                                                                                                                 |
| P12 §§6.2,6.5               | 관리자·행정 업무, 강사 담당 반, 학부모 자녀 범위      | A    | 출결/보강/학생·학부모 연결/포털 및 대시보드 scope 시험. 정산 B03 R12 완료, 플랫폼 경계 B07 R14 완료.                                                                                                                                                                 |
| P13 §§6.2,6.5               | 기존 학부모 계정 연결 및 강사의 담당 학생 연결        | A    | student/teacher parent-link 경로; sqlite-parent-link, sqlite-teacher-parent-link; d30620f, bd81941.                                                                                                                                                                  |
| P14 §6.2                    | 학부모 자녀별 조회·수납 영수증                        | A    | routes/p, routes/p/receipt/[id]; sqlite-parent-portal, sqlite-parent-receipt; 8d3d4b2, f1480c6.                                                                                                                                                                      |
| P15 §6.3                    | 로컬 멤버 디렉터리와 초대 메타데이터                  | A    | routes/settings/members, simulationCreateLocalInvite, local_academy_invites; sqlite-member-directory, sqlite-invite-accept-boundary; 36b3ea8, 1ed31c9. 원장 기록 R2.                                                                                                 |
| P16 §6.3                    | 위임 및 지정 대상 계정 관리                           | D    | 현행 멤버십/강사 연결과 일반 계정 권한은 위임 계약과 다름. D03.                                                                                                                                                                                                      |
| P17 §6.3                    | 초대 수락 및 실제 가입                                | D    | invite/accept 명시적 차단; 로컬 레코드는 토큰이 없는 local_only. D04/E01.                                                                                                                                                                                            |
| P18 §6.4                    | 전체관리자 학원 생성                                  | A    | routes/platform/academies, sqlite-platform-academy-create; a51c0a2.                                                                                                                                                                                                  |
| P19 §6.4                    | 전체관리자 상태 변경/플래그/멤버 관리                 | A    | B01 R10 및 B02 R11 완료. 플랫폼 직접 접근 B07 R14 및 미지원 초대 차단 B08 R15 완료.                                                                                                                                                                                  |
| P20 §6.4                    | 플랫폼 진입·관리 화면 역할 가드                       | A    | B07 R14 직접 접근 및 권한 철회 검증 완료.                                                                                                                                                                                                                            |
| P21 §6.5                    | 대상별 인앱 공지 및 조회                              | A    | routes/communications, simulationCommunicationsData, routes/p; sqlite-announcements, 00ef519.                                                                                                                                                                        |
| P22 §6.5 및 2026-05-12 결정 | 소통 화면의 운영 통계                                 | A    | C01 R16 현재 학원 집계 및 기존 카드 렌더링 검증 완료.                                                                                                                                                                                                                |
| P23 §6.6                    | 학원 단위 학부모 포털/소통 기능 설정                  | A    | routes/settings/academy, sqlite-academy-settings, sqlite-communications-settings, sqlite-parent-portal, sqlite-announcements.                                                                                                                                        |
| P24 §6.6                    | 입금 자동화 플래그의 선택 학원 적용                   | A    | SQLite preview/stage/confirm, sqlite-deposit-preview. 기본값 상충 D06.                                                                                                                                                                                               |
| P25 §6.6                    | 신규/미설정 학원 입금 자동화 기본값                   | D    | 현행 로컬 true 계약과 결정 로그 false 충돌. D06.                                                                                                                                                                                                                     |
| P26 §7.1                    | 학생×수강 청구, 수납·잔액                             | A    | routes/payments, simulationCreateInvoice, simulationPaymentsData, manual-payment, manual-payment-ui. R4–R6.                                                                                                                                                          |
| P27 §7.1                    | 부분 수납/수납 이력·확인·재시도                       | A    | 790c988, 6559ee0, 64b387e, manual-payment, manual-payment-ui.                                                                                                                                                                                                        |
| P28 §7.1                    | 미납 삭제, 기한·설명 저장                             | A    | R4–R6, manual-payment 및 sqlite-parent-portal/receipt.                                                                                                                                                                                                               |
| P29 §7.1                    | 비정상 청구·수강 관계의 조회 정합성                   | D    | B04 R13 관계·권한 수정 및 검증 완료; 비정상 이력 집계/표기 계약 D10 보류.                                                                                                                                                                                            |
| P30 §7.2                    | 학생별·이벤트·임의 할인                               | D    | InvoiceLine/Payment 및 SQLite 청구 구조에서 할인 계약 미확정. D01.                                                                                                                                                                                                   |
| P31 §7.2                    | 카드 할부 기록·표시                                   | D    | 현행 청구/수납 모델에 해당 저장·표시 없음. D02.                                                                                                                                                                                                                      |
| P32 §7.3                    | 수기 입금·모의 수집·매칭 제안·확정·출처               | A    | sqlite-deposit-preview, manual-payment; 14106cf, aca06ff, 903a303, 5921e83, be296c3.                                                                                                                                                                                 |
| P33 §7.3                    | 실제 공식 은행 API                                    | E    | src/lib/server/banking 및 integrations-checklist.md. E02.                                                                                                                                                                                                            |
| P34 §§7,11                  | 클래스별 정산 및 CSV                                  | A    | routes/reports/course-revenue 및 export, simulationCourseRevenueData, manual-payment, sqlite.test.ts. 기존 범위 B03 R12 검증 완료.                                                                                                                                   |
| P35 §8                      | 출결 일시·상태·사유·담당 범위·수정 감사               | A    | routes/attendance, sqlite-attendance-scope, attendance-audit; 6ab0448.                                                                                                                                                                                               |
| P36 §8                      | 보강 등록·삭제 및 담당 반, 서울 날짜                  | A    | routes/makeups, sqlite-makeup-scope, 33f17ef, 61ec6d4, 023c27c.                                                                                                                                                                                                      |
| P37 §8 및 2026-05-11 결정   | 보강 수정·감사 로그·캘린더                            | F    | 결정 로그에서 MVP 제외. 출결 감사와 구별.                                                                                                                                                                                                                            |
| P38 §9                      | 관계 및 학원 귀속 데이터 모델                         | A    | SQLite membership, parent_student_links, attendance/makeup의 enrollment 경유 귀속, 범위 시험. B02 R11 및 B03 R12 완료; B04 R13 확정 범위 완료; C02 R17 완료; D10 보류.                                                                                               |
| P39 §10                     | 실제 제품 페이지·라우팅                               | A    | /students, /teachers, /courses, /enrollments, /attendance, /makeups, /payments, /reports, /communications, /leads, /p, /settings/academy, /settings/members, /platform 및 문의/신청. PRD의 경로 예시는 별도 alias 요구로 취급하지 않음. 직접 접근 경계 B07 R14 완료. |
| P40 §11                     | 반응형 내비게이션 및 역할별 기본 UI                   | A    | Navigation.svelte, navigation-responsive.test.ts, 0d023c2, R7/R8.                                                                                                                                                                                                    |
| P41 §11                     | 강사 담당 반 및 상위 스태프 대시보드                  | A    | simulationTeacherDashboard, simulationDashboard; sqlite-teacher-dashboard; R7/R8.                                                                                                                                                                                    |
| P42 §11                     | 데이터 밀도 2–3안 및 현업 선택                        | D    | 현재 화면 구현이 변형 계약/선택 완료를 증명하지 않음. D05.                                                                                                                                                                                                           |
| P43 §§11–12                 | 실제 브라우저·접근성·통합 수락                        | B    | B06 지정 역할·업무 실기 및 좁은 화면·키보드 통과. 포괄 접근성/실환경은 별도.                                                                                                                                                                                         |
| P44 §12                     | 로컬 자동 시험·타입 검사                              | A    | 현재 437/437, 0 errors/0 warnings. 전체 build/lint 미실행.                                                                                                                                                                                                           |
| P45 §12                     | 실계정·실제 제공자 통합 검증                          | E    | 실계정 E2E 및 Secrets 필요. E04.                                                                                                                                                                                                                                     |
| P46 §13                     | 개발 절차 및 문서 유지                                | F    | 제품 기능 추가 대상 아님; 기존 agent 정책 및 이 문서의 실행 증거.                                                                                                                                                                                                    |
| P47 §14                     | 다학원 전환                                           | A    | P07과 동일 완료 기능. 중복 작업 금지.                                                                                                                                                                                                                                |
| P48 §14                     | 위임·추가 공지 세그먼트·은행·약관·운영 bootstrap 결정 | D    | 기존 기능은 유지. D03, D08, D09 및 E01/E02.                                                                                                                                                                                                                          |

## 4. 승인 설계별 확장 요구

근거: docs/superpowers/specs/2026-05-28-platform-and-academy-leads-design.md, 2026-05-15-invite-email-design.md, 2026-05-19-invite-sms-phone-design.md, 2026-05-19-live-oauth-design.md. 해당 설계의 관련 절과 실제 소스를 대조했다.

| ID / 근거                             | 요구                                                            | 상태 | 증거/잔여                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------- |
| S01 플랫폼·Lead §2                    | 공개 학원 문의 저장·큐·상태·연락/거절                           | A    | fd7f6ad, d1ed651, a5ea44f, e1458c7; sqlite-academy-inquiry, sqlite-platform-inquiries.                               |
| S02 플랫폼·Lead §2                    | trial 승인 및 기간 기본 7일, 원장 초대 기록                     | A    | R2 e616ee4; sqlite-platform-inquiries. 로컬 메타데이터만.                                                            |
| S03 플랫폼·Lead §2                    | trial → active 정식 승인                                        | A    | R1 a958dfb; sqlite-platform-inquiries.                                                                               |
| S04 플랫폼·Lead §2                    | 만료 업무 차단·안내 및 기존 예외                                | A    | R3 5b4ab2b, 명시 선택 쿠키 및 요청 경계; sqlite-trial-expiry. 쿠키 없는 경우 B05, 연락 CTA D08.                      |
| S05 플랫폼·Lead §3                    | 학원별 공개 상담 신청 및 내부 목록·등록                         | A    | 057967e, b8a04a5; sqlite-lead-scope.                                                                                 |
| S06 플랫폼·Lead §3                    | 상담 상태·상세·메모·종료 사유                                   | A    | 9c80271, 25f5336, dddecb0; sqlite-lead-detail, sqlite-lead-scope.                                                    |
| S07 플랫폼·Lead §3                    | 학생 전환 및 최초 수강일                                        | A    | 77924be, ab80347; sqlite-lead-convert, sqlite-lead-enrollment.                                                       |
| S08 플랫폼·Lead §3.2                  | 직접 등록 스태프 createdByUserId                                | A    | C02 R17 검증된 staff 등록자 저장 및 기존/web null 보존 완료.                                                         |
| S09 플랫폼·Lead §§3.2,6               | 선택적 담당자 및 같은 전화번호 최근 표시                        | D    | assignedToUserId 선택 계약; 동일 번호 자동 병합 제외. 최근순 목록 존재, 별도 동일 번호 표시의 의미 결정 D08.         |
| S10 초대 이메일/SMS §§6–7             | 로컬 메타데이터 생성                                            | A    | P15와 동일. 실제 수락·재발송/철회 전체 흐름 완료 아님.                                                               |
| S11 초대 이메일/SMS §§6–7             | 플랫폼/학생 화면 초대 기록·철회 경로                            | D    | 플랫폼 목록 빈 초대 배열, SQLite 전용 경로 미구현; 학생 초대 명시 차단. D07. Mongo 전이 방지 B08 R15 완료; D07 보류. |
| S12 초대 이메일/SMS, OAuth 설계       | 스태프 이메일 일치, 부모 토큰 수락, 만료·일회 사용              | D    | SQLite 수락 차단 자체는 검증 완료. 진짜 수신자 신원/토큰 계약 D04 필요.                                              |
| S13 알림·동의 설계 및 2026-09-10 결정 | 학부모 로컬 이메일 수신 설정                                    | A    | routes/p/settings, sqlite-parent-settings; e4af90b.                                                                  |
| S14 알림·동의                         | 부모 연락처/SMS/푸시 동의 및 실제 채널 연결                     | D/E  | 로컬 이메일 이외 설정은 별도 계약 D07; 실제 발송 E03.                                                                |
| S15 플랫폼·Lead §6                    | 실제 trial 기간 중 외부 발송 제한                               | E    | 로컬은 외부 발송 경로 차단. 실제 운영 발송 연결 후 별도 시험 E03.                                                    |
| S16 설계의 제외 범위                  | 자동 수강/자녀 연결, slug/커스텀 도메인, 자동 연장 및 자동 병합 | F    | 현재 승인된 수동 절차 보존; 새 요구로 선정하지 않음.                                                                 |

## 5. 실행 가능한 잔여 작업 — 검증 보완(B) 및 누락 구현(C)

우선순위는 감사자가 제안한 실행 순서이다. P0 = 기존 권한/격리/읽기 정합성, P1 = 이미 명시된 로컬 제품 계약 누락, P2 = 통합 검증. B 항목은 먼저 격리 fixture에서 현재 계약 위반 재현 여부를 확인하고 필요한 최소 변경만 한다. 현재 시험이 통과했다는 이유로 새 수락 조건도 통과했다고 판정하지 않는다.

### B01 (P0) 플랫폼 학원 상태·기능 플래그 변경 — R10 완료

- 근거: PRD §§6.4,6.6, 플랫폼·Lead §2의 상태 전이.
- 기준 HEAD: b64736a83dd43f13002367a96889e94f7ab8cf00. 격리 fixture에서 기존 세 액션의 위조 권한·중복 ID 처리 및 잘못된 체크박스 값 허용(7건 실패), 직접 상태 helper의 기본 학원 비활성화 및 trial→active 변경(2건 실패)을 재현했다.
- 수정: src/routes/platform/academies/+page.server.ts의 세 SQLite 액션에 기존 validDirectoryFields를 재사용한 입력 검사 및 명시적 SQLite 분기 적용. src/lib/simulation/sqlite.ts의 simulationUpdateAcademyStatus, simulationUpdateAcademyFlags에 기존 생성·문의 승인 방식인 BEGIN IMMEDIATE, selectedSimulationMembership의 영속 권한 재검증 및 rollback 적용. 상태 확인과 변경은 동일 트랜잭션에서 수행하며 기본 학원 비활성화와 inactive 이외 재활성화를 함수 자체에서도 거부한다. 별도 권한 프레임워크 없음.
- 기존 필수 ID 누락은 수정 전에도 400이며 Mongo 연결 호출 0이었다. SQLite 분기를 명시적으로 완결했을 뿐 외부 호출 발생 결함으로 판정하지 않는다. 기존 전역 전체관리자 대상 관리 권한, 비활성 학원 플래그 저장, D06 기본값 및 Mongo 경로는 유지한다.
- 검증: 기존 fixture에 17개 시험 추가; 위조 권한/권한 강등 및 formData 처리 중 변경, non-demo 선택, 누락/중복/추가/파일/비정상 요청, 잘못된 플래그, 대상 없음, 기본 학원 및 trial 상태 보존, 정상 변경과 다른 대상 불변, 세 액션의 AFTER trigger RAISE(FAIL) 후 전체 DB snapshot rollback 및 후속 성공을 검증했다. 관련 11개 파일 103/103 PASS. npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 실행 증거: 최초 red d26d7dd5-3199-431e-a851-3e145c5db19e, 직접 helper red e14a4972-a4b8-45bb-8e76-d4d041306e70, 수정 후 집중 b2c6004c-f49e-4741-97eb-76f9ecb69458, 회귀 2b0acf47-a2ba-4e61-a92b-7c138bea4853, 정적 d223cb16-e5b7-4051-a9bd-4868481aa1ad. Experience 8f6bd2cc-f6e5-447f-b2d2-1cf611709355, e9fcec70-20b1-4a77-90df-10a8bbcf0a48, 74a76841-8de7-4a84-85bd-db786528bb3e, f259ebf6-19b8-4831-a2ec-ec2638ff21ed.
- B01 종료. P19는 B02 멤버 관리 검증이 남아 있으므로 전체 완료로 승격하지 않는다. R9 전체 437건은 당시 기준 기록이며 R10 전체 시험 재실행은 하지 않았다.

### B02 (P0) 플랫폼 기존 멤버 관리 검증 — R11 완료

- 근거: PRD §§6.2–6.4 및 원장 초대 전용 원칙.
- 기준 HEAD: 15352b96a24383dc88b0fb6b7ba19509698c4fe4. 격리 fixture에서 세 액션의 위조 권한, formData 처리 중 권한 강등, non-demo 선택, 중복 ID 허용 및 미등록 사용자 추가, 고아 전체관리자 집계, 고아 강사 연결을 재현했다(15건 예상 외 성공). 별도 post-write RAISE(FAIL) 시험에서 INSERT/DELETE/UPDATE 오류 후 실제 변경이 남는 문제 3건도 재현했다.
- 수정: src/lib/simulation/sqlite.ts의 simulationMutateMember에 R10의 BEGIN IMMEDIATE 및 selectedSimulationMembership 영속 권한 검증을 재사용했다. 추가·연결에는 users의 기존 신원 확인, 기존 역할·중복·동일 학원 강사 및 연결 중복 제한을 적용하고, 삭제 시 제출 역할이 아닌 저장 역할과 실제 users JOIN을 이용해 마지막 전체관리자를 보호한다. 기존 parent_student_links 삭제 트리거를 그대로 사용하며 오류 시 전체 트랜잭션을 rollback한다. src/routes/platform/academies/[academyId]/members/+page.server.ts의 기존 세 액션은 validDirectoryFields 재사용, 실제 actor 전달, 400/403/500 오류 반환만 보완했다. 기존 계정 연결 허용 역할 유지, 신규 사용자/원장 계정 생성·초대 수락·권한 위임·Mongo 경로 변경 없음.
- 검증: 신규 sqlite-platform-members.test.ts 24건, 기존 platform.test.ts의 미등록 lane-member fixture를 기존 testuser 신원 및 actor 계약으로 교정. 권한 강등·실제 멤버십 철회, 미등록 ID, 마지막 실제 전체관리자 보호 및 복수 관리자 중 정상 삭제, 동일 학원 강사 연결·중복 제한, 세 post-write 실패 및 학부모 연결 삭제 실패 rollback, 다른 학원 불변 및 정상 후속 요청을 검증했다. 관련 12개 파일 123/123 PASS, npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 실행 증거: baseline red 1dbb6781-58c1-4964-a8c1-3cabeed608c1, 실제 부분 변경 red b0baa120-5f78-4edd-b576-f014322768ef, 집중 green fbbdcafb-a2df-4236-9a8e-71ce48f9436d, 회귀 8a06b674-a46b-4c32-94b6-fb025abdb0f8, 시험 helper 타입 오류 b71c526e-0281-4038-97cf-df0efe260369 및 교정 후 회귀 4a007774-c7a0-4cc9-8e63-99a45b490269, 정적 67cbc3e6-ca17-46b3-9ce8-716e0fd903d8.
- Experience: d6ca843d-48da-4862-b1a2-9c22556ce9c0, 88dbdcf0-ff2d-4326-ac33-cb4eca1b7cc1, 50adef43-6c1c-41b3-aff7-16de82618ade, 862ec1ef-471e-43e9-9de4-81f020c8578b, e96ed9a2-6113-45fe-a1aa-41df31626878, ee154256-15e0-4a0a-a627-f8af6826d12d, baacec37-e8b1-464a-9b0a-cce587ece246.
- B02 종료. P19의 기존 상태 변경·기능 플래그·멤버 관리 검증은 B01/B02 완료로 A. B07 플랫폼 직접 접근 및 B08 미지원 초대 액션은 별도 잔여; D03/D07 계약은 변경하지 않는다. R11 전체 시험은 재실행하지 않았다.

### B03 (P0) 클래스 정산과 CSV의 담당·학원 관계 — R12 완료

- 근거: PRD §§6.5,7,9,11.
- 기준 HEAD: 7ac27653abb9f3fb4ec1b7d2621a948fb5df3434. 신규 격리 fixture에서 화면 7건 및 CSV 독립 2건의 실패를 재현했다. 정상 담당 반의 월 수납 2건/5,000원과 미납 1건/3,500원이 비정상 관계로 인해 3건/5,555원 및 4건/1,336,277원으로 잘못 집계되었다. 타 학원·고아 강사 연결, stale role/link, 명시적 선택 누락도 재현하였다. 기존 권한 철회·체험 만료 차단은 수정 전에도 통과했다.
- 수정: src/lib/simulation/sqlite.ts의 기존 simulationCourseRevenueData에 명시적 호출자 scope를 전달하고 동일 읽기 트랜잭션 내 attendanceMember, makeupEnrollmentJoins, makeupEnrollmentPredicate, makeupScopeParams를 재사용한다. 학생·수강·클래스·강사의 학원 귀속, 청구 학생과 수강 학생 일치를 검증한다. 타 학원·고아 강사 연결은 빈 결과/경고, stale·revoked scope는 null로 반환한다. 화면과 CSV는 기존 단일 집계 함수를 그대로 공유하고 거부된 scope는 403으로 처리한다. 월 수납 및 전체 수납 차감 미납 잔액 계산식은 변경하지 않았다.
- 검증: 신규 sqlite-course-revenue.test.ts 12건, 기존 sqlite.test.ts 직접 호출 및 manual-payment.test.ts 리포트 fixture에 명시적 scope 적용. 정상 담당 반/타 담당 반/타 학원, null·비정상 연결, orphan·cross-tenant 및 학생 불일치 관계, 서울 월 경계, 부분 수납 및 미납 잔액, 화면·CSV 일치와 읽기 전후 fixture 불변을 검증했다. 관련 14개 파일 111/111 PASS. npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 실행 증거: 화면 red 2d253c50-9c3b-4ab3-b6e2-d138354ed49e, 독립 CSV red 3db44a08-7a05-41d1-9286-8fac2b493ce6, 집중 green 4a383b8c-65ce-4aeb-bab0-723a259870eb, 회귀 c806dd77-079a-4dec-8700-ce0623693cb4, 신규 시험 타입 오류 ae067607-b291-46d6-bd6c-101e9f5256ed 및 교정 후 회귀 14c5ba7e-768c-437a-9c80-f686361c1232, 정적 acb3700b-8989-4d6a-a3d0-39eeba6d45a4.
- Experience: 69b484d1-ed86-4245-8483-dc48c1c39c90, c80b197f-425f-48de-bf6f-79e054516d3e, 0a863105-bfdd-4330-9361-fb242a063b01, 3de82dc9-aa4c-47e7-98fb-e6849f00a896, 0ff8967b-2afd-4f1e-af70-0f40a1c6c9fc, 03e35f01-8605-4fcc-b6c1-55b4ec844ed1, 017537a0-4bc6-433d-b228-635171fd2411.
- B03 종료. P34는 기존 범위에서 A로 갱신한다. B04 일반 수납·대시보드 읽기 정합성은 별도 잔여. Mongo 경로, 권한 범위, 금융 데이터, 운영 상태 변경 없음. R12 전체 시험 및 실제 브라우저 시험은 실행하지 않았다.

### B04 (P0) 기존 수납·대시보드 재무 읽기 정합성 — R13 확정 범위 수정 완료, D10 보류

- 근거: PRD §§6.5,7.1,9. 기준 HEAD: 84f81e2905762a17c2aaba69eedd00bb09bb3372.
- 재현: 격리 fixture에서 동일 학원 학생 불일치 청구/수납 이력 및 타 학원 학생을 참조하는 수강에 잘못된 클래스명 Other class가 표시됨을 각각 확인했다. 수납 loader는 영속 역할이 변경된 요청을 허용했고, 수납/대시보드 loader는 명시적 해석 학원이 없으면 다른 학원으로 fallback했다(대시보드 미납 8건/437,000원). 최초 7건 중 4건 실패; 잘못된 관계의 목록·이력·타 학원 학생 사례를 분리한 독립 시험 3건 모두 실패했다(최초 실패 1건 중복).
- 수정: simulationPaymentsData의 기존 청구·수납 이력 LEFT JOIN에 e.student_id=i.student_id 조건을 각각 추가했다. 소유 학원 청구/수납 행과 금액·설명·기존 수강 미연결 이력은 보존하며 잘못된 클래스명만 null로 반환한다. B03과 달리 유효하지 않은 수강 관계를 이유로 전체 금융 행을 제외하지 않는다. src/routes/payments/+page.server.ts는 명시적 resolved academy 및 simulationFinanceActor의 저장 역할 일치를 요구하고, src/routes/+page.server.ts의 상위 스태프 대시보드는 명시적 resolved academy가 없으면 기존 emptyStats를 반환한다. 공유 simulationFinanceActor, simulationDashboard의 집계식, 기존 mutation 및 입금 preview/confirm/provenance 로직은 변경하지 않았다.
- 검증: 신규 sqlite-finance-reads.test.ts 9건(미확정 정책 현행 관찰 1건 포함), 기존 manual-payment.test.ts 및 manual-payment-ui.test.ts fixture에 명시적 해석 학원 추가. 정상 과거 수납, 부분 수납 3,000원/잔액 7,000원, 수강 고아 이력, 유효 입금 출처, 타 학원 정보 차단, 권한 철회, 조회 전후 전체 fixture 불변을 확인. 관련 11개 파일 99/99 PASS(보류 관찰 시험 포함). npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 미확정 이력 정책 D10: 음수 -1,000원·미확인 method·잘못된 날짜를 가진 레거시 수납이 현행 잔액 101,000원에 반영된다. 고아 학생 청구 90,000원은 목록에 없지만 대시보드에는 포함되어 미납 1건/90,000원 차이가 난다. 고아 청구를 참조하는 수납 이력도 기존 inner join에서 표시되지 않는다. 신규 누락/삭제/수정 없이 현재 동작을 보존했다. 회계적 인정·별도 표기·조회 범위 및 조정 방식은 D10에서 결정한다. 이 현행 관찰 시험은 승인된 회계 계약이 아니다. B04 전체 완료로 승격하지 않는다.
- 실행 증거: 최초 red 72d9bfae-683a-49b1-82ad-db79257ade80, 독립 관계 red 88964ff1-1a92-4451-81e6-7e331ee27436, 집중 green 58d4339a-6586-4688-96b2-4e4ccb10dbeb, 회귀 e505c158-86d4-4cef-99bd-e6a81636249b, 정적 e7bc7c3e-0c20-42d3-a26c-aba65d45334d. Experience 9b3cac7b-9683-4550-865c-8f2d16db09ec, 0f8e08b6-3b82-4fd4-9961-ce6f29054e25, 5b39cb71-0bac-4dd4-a67f-dafa9432171c, 052ea9c9-3ac8-4b76-9793-7c4a3a5378c8, a53e541f-ee82-4c5b-9f6e-fe8a3a848734.
- R13 확정 범위 수정·검증 종료. D10 결정 전 집계 처리 미완료. 실제 금융 데이터 수정, 신규 권한, 외부 연동, 운영 변경 없음. 전체 시험/실제 브라우저 시험은 미실행.

### B05 (P1) 체험 만료 안내의 쿠키 경계

- 근거: 플랫폼·Lead §2.4–2.5 및 R3 승인 범위.
- 소스: src/hooks.server.ts, src/lib/server/active-academy.ts, simulationExpiredStaffContext, src/routes/trial-expired/+page.svelte.
- 부족: 명시 선택 쿠키가 없는 만료 전용 멤버십의 안내 동작 검증. R3의 선택 쿠키 차단/안내 구현은 완료.
- 검증: 만료된 단일 학원, 복수 학원 중 유효한 선택, 만료/비활성 구분, 허용된 전체관리자/학부모 예외, 요청 차단 및 데이터 불변.
- 선행조건: 만료된 권한을 복구하거나 새 기본 학원 접근 권한을 만들지 않는다. 실제 연락처 CTA는 D08.
- 구현: 해석 가능한 멤버십이 없을 때만, 쿠키가 있다면 그 학원에 한정하고 쿠키가 없으면 유일하게 확인된 만료 스태프 멤버십만 안내에 사용한다. 만료 멤버십은 업무 context·선택 쿠키로 저장하지 않는다. 유일하지 않거나 다른 학원이 명시된 경우 기존 차단을 유지한다.
- 시험: 기준 실패는 쿠키 없는 만료 전용 행정 사용자의 GET /가 200으로 통과한 경우. 교정 후 집중·회귀 4개 파일 32/32 통과. GET/HEAD 안내, mutation 차단, 안내 자체 허용, 기존 유효 멤버십 및 학부모·전체관리자 예외, 비활성 구분, 위조·불일치 선택 거부와 fixture 데이터 불변 확인. 연락처 CTA·실서비스 변경 없음.

### B06 (P2) 현행 제품 통합 수락 및 접근성

- 근거: PRD §§11–12 및 기존 Simulith 검증 계획.
- 소스: src/lib/components/Navigation.svelte 및 현행 각 라우트; docs/current-status.md, docs의 Simulith 이력, navigation-responsive.test.ts.
- 부족: R9 기준 SHA에서 역할별 실제 브라우저 화면·키보드·반응형·폼 전환 및 통합 업무 수락 미실행. 과거 성공은 현재 실기 성공이 아니다.
- 검증: 격리 합성 DB를 쓰는 브라우저로 관리자·행정·강사·학부모·전체관리자의 허용/거부, 학원 전환, 출결·수납·Lead·문의·대시보드 핵심 플로, 좁은 화면과 포커스. 전체 lint/build 및 독립 감사.
- 선행조건: 기존 운영 프로세스/DB를 건드리지 않는 검증 계획과 승인된 실행 환경. 실계정/외부 채널은 E04.
- 검증 기준: 로컬 `aea867bd228426ed4c340e83b700ae7ce4125da7` (B05 포함). Svelte 0 오류·경고, 전체 단위 시험 74개 파일 555/555, 전체 lint 및 build 모두 통과. 초기 단위 시험 옵션의 미지원 reporter는 제거하고 동일 HEAD에서 정상 실행했다.
- 실제 실기: Chromium 및 역할별 새 합성 SQLite로 관리자 대시보드·출결·수납·상담·학원 전환, 행정 상담·수납 허용과 플랫폼 거부, 강사 출결 허용·상담 거부, 학부모 포털 리다이렉트 및 출결·수납 거부, 전체관리자 문의와 연락 완료, 만료 전용 쿠키 없는 스태프의 안내 리다이렉트를 확인했다. 관리자 출결·청구·상담 및 전체관리자 연락 완료는 실제 폼 실행 후 격리 SQLite를 읽기 전용으로 대조했다.
- 접근성 검증 범위: 390px 화면에서 Tab 포커스와 Enter로 실제 모바일 메뉴를 열었다. 화면 접수 시각 UTC 15:00은 문의 목록에서 서울 다음 날 00:00으로 보였다. 전 페이지 접근성 또는 모든 보조기기 시험을 통과했다는 의미는 아니다.
- 실행 증거: 관리자 Chromium `7943f79f-c10b-4c5b-9bd7-3e39450443f6`, 행정·강사·학부모 `3d2e58cf-587f-4435-9800-dc525a985f71`의 완료된 역할 출력, 전체관리자·만료 안내 재실기 `932992bb-0443-4659-9b3b-54f50bf871e0`. 8장의 실제 화면을 합성 데이터 검토 PDF로 정리했다. 별도 읽기 전용 감사에서 8개 캡처, 네 가지 SQLite 변경 결과, 전체 단위 시험·lint·build 증거를 대조했다. 키보드 및 역할 HTTP 응답은 실행 영수증에 기반한다. 로컬 수락 범위 완료. 승인 필요한 D/E, 운영 인증·외부 발송·운영 배포는 실행하지 않았다.

### B07 (P0) 플랫폼 직접 라우팅 및 선택 경계 확인 — R14 완료

- 근거: PRD §§6.4,10. 기준 HEAD: b1ef6de1db73e5bf737327728976eb4ea447cd74.
- 기존 경계: hooks.server.ts는 요청마다 영속 멤버십과 선택 학원을 해석한다. src/routes/platform/+layout.server.ts 및 하위 조회·변경 핸들러에는 기존 ensurePlatformSuperAdmin 검사가 있다. 비전체관리자의 기본 학원 플랫폼 루트/학원/멤버 경로는 일반 demo fallback으로 hook을 통과했지만 기존 레이아웃·조회·변경 역할 검사에서 거부됨을 확인했다. hook fixture의 mock resolve 200은 실제 관리 화면 노출이나 데이터 변경 성공이 아니다. 문의 경로의 기존 명시 검사 및 B01/B02 영속 변경 권한 검사는 유지한다.
- 재현: 신규 격리 시험 13건 중 6건 실패. 기본 학원 academy_admin/office/teacher의 세 플랫폼 경로 GET/POST hook 허용, hook 해석 후 영속 전체관리자 역할을 철회한 학원/멤버 관리 조회, 다른 학원 학부모의 루트 /p 리다이렉트 누락. 기존 새 요청의 철회 차단, 타 학원·유효하지 않은 명시 선택·학부모·비로그인 플랫폼 요청 차단, 하위 역할 검사 및 문의 조회의 영속 권한 재검증은 통과했다.
- 최소 수정: 기존 simulationRouteAllowed의 플랫폼 문의 조건을 /platform 및 하위 경로에 적용해 기존 demo+super_admin 경계로 통일. src/routes/+layout.server.ts의 limitedSimulation 루트 조기 반환은 parent를 제외하여 기존 /p 리다이렉트로 연결한다. 기존 simulationAcademiesData 및 simulationAcademyMembersData는 명시적 actor/선택 학원/역할을 전달받아 selectedSimulationMembership을 같은 읽기 트랜잭션 안에서 재사용한다. 기존 서버 역할 검사 및 조회 함수는 유지하며, 권한 거부 403과 승인된 미존재 대상 404를 구분한다. 플랫폼 전용 레이아웃, hooks 구현, 기존 B01/B02 변경 액션, 문의/초대 액션, Mongo 경로는 수정하지 않았다.
- 검증: 신규 sqlite-platform-boundary.test.ts 15건 및 관련 14개 파일 147/147 PASS. 역할별 직접 GET/POST, 기본 학원 및 쿠키 미지정의 기존 해석, 다른 학원 선택과 없는 선택, 새 요청 및 요청 중 권한 철회, 위조된 locals의 관리 조회, 권한별 메뉴/제한 안내, 학부모 리다이렉트, 승인된 학원 비활성화·멤버 추가·문의 연락 완료 POST와 저장 결과 및 격리 fixture 복원, B01/B02와 학원 전환·체험 만료·학부모·RBAC·기존 초대 수락 차단 회귀를 확인했다. 신규 fixture의 Mongo/live auth mock 호출 0. npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 실행 증거: baseline red 746d908e-2f69-4681-a8bd-fb4beaa1a0a8, 집중 green b81bb42d-9478-40c3-aa38-9cebb6614b87, 회귀 0cf151c5-adda-4d51-a443-edbbd278d21e, 최초 정적 검사 시험 타입 오류 65c6591c-022a-47a3-8d2f-2e2e58677a4c, 교정 후 회귀 7f35f8fa-10bc-4be2-8de3-76225bc5601c, 최종 정적 6e2b9c47-c09b-464e-896e-eb6a97b4a48a. Experience 1b0d1d4e-7ca1-43a1-8c17-3370dc49b94c, 6696c1bf-c6e4-4bd2-a9ec-0ffcd1c2c49c, b12014f4-58f7-4ecd-ab69-3ea0fc93262c, 65373cbf-ba8d-4f4a-a61b-f2a938ea1146, bb472b21-3332-4914-8499-3147a052743f, 828e6107-0560-4890-92c3-89487bad074b.
- B07 종료, P20 기존 범위 A. B08 별도 유지, D10 미확정 금융 정책 변경 없음. 신규 플랫폼 권한 및 타 학원 플랫폼 접근 확대 없음. 전체 제품 시험·실제 브라우저 시험은 이번 회차 미실행. 외부 연동·push·merge·배포·운영 변경 없음.

### B08 (P0) 미지원 초대 액션의 SQLite 실행 경계 — R15 완료

- 근거: PRD §6.3, 승인 초대 설계 및 기존 수락 금지. 기준 HEAD: 6ba5d6376bf164a72065eff649f7215c46cff053.
- 재현: 플랫폼 createInvite/resendInvite/revokeInvite는 기존 전체관리자 역할 검사 이후 SQLite 실행 차단 없이 유효한 합성 ObjectId 입력에서 각각 createAcademyInvite/resendAcademyInvite/connectDB mock에 도달했다. 모든 외부 경로는 예외를 발생시키는 mock으로 차단하여 실제 MongoDB 접속·인증·발송은 수행하지 않았다. 비정상 ID는 기존 400 반환, 유효 ID는 요청 본문을 파싱하는 경로가 존재했다. 신규 기준 시험 13건 중 12건 실패, 기존 권한 철회 후 신규 hook 요청 차단 1건 통과.
- 최소 수정: src/routes/platform/academies/[academyId]/members/+page.server.ts의 세 초대 액션에 기존 ensurePlatformSuperAdmin 직후 isSqliteSimulationMode 조건과 fail(403)을 각각 추가(제품 소스 6행). 학원 ID 해석·본문 파싱·Mongo 및 외부 처리 전에 종료한다. 기존 권한 검사·B01/B02/B07·Mongo 분기·학생 초대·설정·수락 경로는 변경하지 않았다. 신규 초대 처리 계층 없음. 플랫폼 기존 생성 폼 표시 자체는 이 실행 경계 수정 범위 밖이며 UI는 변경하지 않았다.
- 검증: 신규 sqlite-platform-invite-boundary.test.ts 14건 포함 관련 11개 파일 135/135 PASS. 합성 유효 ObjectId/비정상 ID, 본문 파싱 차단, 역할별 직접 POST, 다른 학원/누락 선택, 위조 또는 철회된 locals, 철회 후 새 hook 요청을 검증했다. 기존 승인된 settings local_only 생성·저장 확인, 토큰 필드 없음, 설정 재발송·학생 SMS 생성/재발송·수락 조회/액션 차단 및 기존 초대 레코드 불변 확인. 신규 시험의 외부 처리 mock 호출 0건. 첫 수정 후 시험은 멤버십 삭제·재삽입으로 인한 rowid 순서 차이 때문에 1건 실패했으며, 논리적 행 정렬로 시험만 교정하여 통과했다. npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 실행 증거: 기준 red 2aa53e0c-0292-455c-a8e9-81215a27d44e, 최초 수정 후 시험 순서 비교 실패 e29e5fe1-0673-4b64-929c-65e011b9b3bb, 교정 후 집중 green 37f7f145-fe57-4291-8aac-c28dc8f66171, 최종 회귀 c43931d1-1071-4d53-8864-23837b483a3a, 정적 b1fcaf99-5c26-4a08-9027-05a691911e1c. Experience 92ffbf63-d92b-44e6-9039-119c5647479b, 78d3883f-2011-4d30-8053-e2db122ab874, e782166d-d025-4c7b-8320-127eabf72e2e, 671a2651-1073-4277-897e-873017e9ee5e, c8674d4d-d858-4b45-ac06-b800613df9a3.
- B08 종료. P19 기존 범위 A 유지, S11과 P17의 미확정 초대 계약 D04/D07 및 외부 연동 E01/E03 보류 유지. 토큰 발행·신원 변경·발송·멤버십 부여·실제 외부 호출·MongoDB 경로 변경·push·merge·배포·운영 변경 없음. 전체 제품 시험·실제 브라우저 시험은 미실행.

### C01 (P1) SQLite 소통 통계 — R16 완료

- 근거: PRD §§6.5,11, docs/inferred-decisions-log.md 2026-05-12 소통 통계 확장(학부모 연결·계정·학생) 및 현행 MongoDB communications loader의 Lead 상태별 집계. 기준 HEAD: b09884d13a23a85fa4280e97c0b273b48029e8de.
- 재현: 기존 SQLite loader는 집계값을 반환받지 못해 기본값 0을 유지했고, 기존 네 통계 카드가 localTargeting 조건으로 숨겨졌다. 신규 기준 시험 6건 중 5건 실패, 기존 권한 차단 1건 통과.
- 구현: 기존 simulationCommunicationsData의 권한 확인 및 읽기 트랜잭션 안에 단일 집계 쿼리 추가. 선택 학원에 속하는 유효한 학부모-자녀 연결 건수(같은 학원 학생/parent 멤버십/실재 사용자), 실재 사용자 parent 멤버십 건수(미연결 포함), 학생 건수 및 Lead의 new/waitlisted/converted 상태별 건수 반환. 비정상/타 학원/고아 부모 관계는 연결 및 계정 카운트에 포함하지 않는다. Lead는 MongoDB와 같은 현재 학원 레코드 상태 기준으로 집계하며, 과거 converted 레코드의 자녀 관계가 불완전하더라도 전환 상태 자체는 세고 수강과 혼동하지 않는다. 다른 학원의 학생 데이터는 조회하지 않는다. 기능 플래그 OFF는 집계 쿼리를 건너뛰고 6개 값 0을 반환한다.
- 기존 loader의 spread가 새 집계 값을 그대로 전달하므로 src/routes/communications/+page.server.ts는 수정하지 않았다. 기존 +page.svelte 통계 카드의 불필요한 !localTargeting 외부 조건만 제거. 기존 권한·플래그·카드/내비 조건·공지 발행/대상 지정/삭제·학부모 조회·MongoDB 경로 유지. 새 통계 프레임워크·중복 UI·민감 연락처 반환 없음.
- 검증: 신규 sqlite-communications-stats.test.ts 7건 포함 관련 14개 파일 85/85 PASS. 두 학원의 상이한 수치, 별도 빈 학원, admin/office 동일 범위, 비정상 링크·고아 parent 계정, 전환 상태와 수강 분리, 기존 Lead 전환 함수의 실제 학생 생성/대기 감소/전환 증가, 실제 부모 역할 철회 및 관계 제거, actor 철회/위조/선택 누락, 기능 플래그 OFF, 다른 학원 불변, 서버 렌더링의 기존 카드·대상 선택 및 민감 연락처 비노출을 확인했다. 기존 공지 타게팅/학부모 조회/설정/상담/학원 전환/만료/RBAC 회귀 통과. 신규 시험 MongoDB 경로 mock 호출 0. 최초 정적 검사의 신규 fixture 요청 타입 오류 1건만 교정 후 전체 관련 재시험 통과. npm run check 오류/경고 0, 변경 TS/Svelte ESLint·Prettier 및 git diff --check PASS.
- 증거: 기준 red 4ac378c6-0119-48ea-85c2-0f68804ace36, 집중 green a0670e36-d1b9-4610-b15b-12f70bc91e09, 회귀 47f0dcdc-3901-4876-9155-6a0180a5f218, 최초 정적 실패 36a67385-8f1f-45d1-a13f-1010f060c8ae, 교정 후 회귀 dbb18644-dd37-46a3-b0d5-6d3bfc4fb537, 최종 정적 493d17bc-62c1-42f5-b863-484586fcfffb. Experience 1161b3e6-aac4-4523-a190-00f22687987f, ff93fc78-d31d-4779-ab55-a3f3c2ffa097, ec6778f5-e4c9-44b0-9d73-79153e3d92bb, 33d1e8d9-c779-4552-b3c5-b87df5c22678, 0e2decea-4c5d-4c75-a261-98a9b942fd64, 81d1423b-b396-4230-bf80-ba31752eb7cd.
- C01 종료, P22 기존 범위 A. 실제 브라우저/전체 제품 시험 미실행(기존 Svelte 카드 서버 렌더링 확인). 신규 권한·외부 연동·push·merge·배포·운영 변경 없음.

### C02 (P1) 상담 직접 등록자의 provenance — R17 완료

- 근거: docs/superpowers/specs/2026-05-28-platform-and-academy-leads-design.md §3.2의 선택적 createdByUserId(staff 입력 시), MongoDB Lead 모델 및 createStaffLead의 인증된 사용자 ID 저장. 담당자 배정 assignedToUserId(D08)와 구별. 기준 HEAD: 00dfce79eeb22bf237969f790a6617eee5594486.
- 재현: 기존 SQLite leads 테이블과 staff INSERT에 등록자 필드가 없었다. 구버전 격리 fixture의 초기 외래키 참조 설정 오류를 교정한 후 기준 시험 7건 중 6건 실패, 기존 위조 입력/타 학원/권한 차단 시험 1건 통과. 실패에는 이전 등록 시험의 중단으로 후속 행이 없는 경우도 포함된다.
- 구현: src/lib/simulation/sqlite.ts의 신규 leads 스키마에 nullable TEXT created_by_user_id 추가. 기존 PRAGMA table_info 방식으로 컬럼이 없을 때만 ALTER TABLE ADD COLUMN 실행. 기존 행 UPDATE/추정/소급 생성 없음. 기존 simulationCreateLead의 BEGIN IMMEDIATE, selectedLeadStaff 영속 권한 검증 및 INSERT에 검증된 actor.id를 바인딩한다. 공개 신청 INSERT는 그대로 두어 null을 유지한다. 기존 서버 폼 허용 목록, 권한, MongoDB 경로, 조회 projection, UI, 상태/메모/전환/수강 처리 변경 없음.
- 검증: 신규 sqlite-lead-creator.test.ts 7건 포함 관련 14개 파일 87/87 PASS. 구버전 staff/web 행의 모든 기존 값 보존 및 null 컬럼, 관리자/행정과 별도 학원의 검증된 등록자 저장, 공개 신청 null, 위조 등록자/담당자/학원 입력 거부, 타 학원/누락 선택/고아 사용자/미허용 역할/권한 철회 차단. 기존 등록자 권한 철회 후 역사 기록 보존. AFTER INSERT RAISE(FAIL) 시험에서 전체 쓰기 롤백 및 다음 정상 요청 성공. 다른 스태프의 메모·상태·학생 전환·최초/추가 수강 처리 이후 최초 등록자 불변, 최초 수강일 유지. 기존 Lead 조회/등록/상태/메모/전환/최초 수강일, C01 소통 통계, 공지/설정, 학원 전환/체험 만료/RBAC 관련 회귀 통과. 신규 fixture MongoDB 경로 mock 호출 0. npm run check 오류/경고 0, 변경 TS ESLint·Prettier 및 git diff --check PASS.
- 증거: 초기 fixture 실패 47cc37a2-9685-4cb2-8abd-7f51eca0dc88, 기준 red 1b0486ef-0ddd-4eaf-a132-7521dec8facc, 집중 green 134798f2-0319-4ff0-9927-ab6b4787e277, 최종 회귀 b383de6d-ca22-4423-9d04-b31365a63f0a, 최종 정적 95cb7fe5-aa0d-42a6-8ee9-9b8ca168773a. Experience 10d13f69-b892-4cce-8537-5007d5763d67, 0595b81f-4e29-47d2-9563-c484a38ff114, 6714b073-1e97-45d8-a2d7-b19a134e1aa6, d401712d-71ca-4e08-84f8-7362c38755de, e2920ca6-42ed-41cd-9c22-09ae70ba6f7e.
- C02 종료, S08 A. P38의 기존 관계/귀속 범위 A 유지, D10 보류. D08 담당자 배정은 별개 보류. 전체 제품 시험/실제 브라우저 시험 미실행. 신규 감사 프레임워크/UI/권한/외부 연동, push, merge, 배포 및 운영 변경 없음.

### C03 (P1) 서울 시간대 표시

- 근거: PRD §3.
- 소스: src/routes/leads/+page.svelte, src/routes/leads/[id]/+page.svelte, src/routes/platform/inquiries/+page.svelte의 formatDateTime/ISO 절단. UTC 저장값을 시간대 변환 없이 표시하는 부분 확인.
- 부족: 기존 날짜 도우미 또는 서울 시간 포매터를 사용한 표시. UTC 저장 자체는 유지.
- 검증: UTC 15:00 전후의 서울 날짜 변경, 월/연 경계, null/잘못된 입력, 기존 상담·문의 리스트/상세 표시. 다른 화면의 문제까지 확인한 것으로 일반화하지 않는다.
- 선행조건: PRD 기존 서울 시간 기준. 데이터 변경·스케줄러 추가 없음.
- 구현: 세 화면 표시부에 공통 `formatSeoulDateTime`을 연결했다. 기존 서울 달력 포매터·검증을 브라우저 안전 모듈로 옮겨 기존 서버 경로에서 재노출한다. UTC 저장·전송과 원본 `<time datetime>` 값, 별도 UTC 라벨이 붙은 문의 처리·초대 만료, 날짜 전용 값은 변경하지 않았다. 의존성 추가 없음.
- 검증: 집중 Vitest는 UTC/America/Los_Angeles/Asia/Seoul에서 각각 16/16 통과. 실제 Node 및 격리 Chromium에서 12개 입력을 세 시간대로 교차 실행하여 모두 통과. 상담·문의 관련 11개 시험 파일 110/110 통과. Svelte 검사 오류·경고 0 및 변경 파일 ESLint 통과. 운영 데이터가 포함된 화면 시험은 하지 않았다.
- 실행 증거: 집중/정적 f336a8f2-2f15-442e-9da0-7e58d3e603cb, Node 538b307f-e3bf-41e2-afcd-7441e5ab19a3, Chromium 15d05798-6dc2-4f41-a7ce-06f2f2732e6b, 회귀 39d146b5-755b-4993-9c92-df578a9e0309. C03 구현 완료 범위는 세 화면에 한정하며 P04 전체 화면 포괄 판정은 하지 않는다.
- 전체 단위 시험: 74개 파일 553/553 통과 (858fdb6f-8343-4022-8d0d-10dd6a684b88).

## 6. 사용자 결정 원장 — 구현 착수 전 승인 필요

| ID                           | 근거 및 실제 소스                                                                                                                              | 결정할 계약                                                                                                                              | 승인 후 검증                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| D01 할인                     | PRD §7.2; InvoiceLine/Payment 모델 및 SQLite 청구 schema/폼에 확정 할인 데이터 계약 없음                                                       | 학생·이벤트·임의 적용 범위, 정액/정률, 중복 순서·반올림·최대액, 수납 이후 변경/이력 보존                                                 | 금액 경계, 권한/학원 격리, 부분수납·매칭·영수증·정산 회귀                                                     |
| D02 카드 할부                | PRD §7.2; 실제 청구/수납 필드 및 UI에 할부 기록·표시 경로 없음                                                                                 | 청구/수납 중 귀속 단위, 개월수 허용범위, 일시불/미기록 구분, 표시 위치; 기록만                                                           | 금액 불변, 입력·표시, 과거 행, 권한/학원 격리                                                                 |
| D03 위임                     | PRD §§6.3,14; rbac, memberships, 강사 연결 및 설정 경로                                                                                        | 부여자/수임자/행위/대상/기간·철회·감사, 기존 역할과 관계; 직접 원장 계정 부여 금지                                                       | 허용과 거부 조합, 철회, 중복, 대상 외 불변                                                                    |
| D04 초대 수락                | 이메일/SMS/OAuth 설계, auth.ts의 고정 mock, invite/accept 차단, local_academy_invites의 local_only                                             | 신뢰 가능한 신원, 스태프 이메일 일치·부모 토큰, 일회/만료/재발급·철회, 로그인 계약. 현재 mock으로 임의 사용자 생성 금지                  | 합성 수신자 신원·토큰 일치/불일치/만료/재사용, 원자성, 기존 차단·자녀 연결 분리                               |
| D05 데이터 밀도              | PRD §11; 현행 Svelte 화면 및 반응형 내비                                                                                                       | 2–3안의 비교 대상 화면, 평가 기준, 최종 현업 선택; 저장 방식 필요 여부                                                                   | 동일 데이터/동작, 모바일·키보드·가독성, 사용자 선택 확인                                                      |
| D06 billingAutoImport 기본값 | 결정 로그 2026-09-10 false; simulationAcademiesData COALESCE(...,1), preview/stage/confirm 및 settings 초기값 true, 기존 시험도 true 계약 유지 | 기존 학원 미설정과 신규 학원의 기본값 및 이전 정책. 현재 데이터 임의 변경 금지                                                           | 새/기존/명시 ON/OFF, 읽기/변경/매칭 일치, 기존 청구·입금 보존                                                 |
| D07 초대 생명주기·부모 설정  | 초대 이메일/SMS §§6–7, settings/members의 local create, platform inviteRows 빈 값, 학생 초대 차단, p/settings 이메일 동의                      | 플랫폼/학생 기록 생성·조회·취소의 승인 범위/역할·원장 보호; 연락처/SMS/푸시 동의의 로컬 기록 계약. 실제 수락 D04 및 발송 E03과 분리      | 재사용 local_only 레코드, 만료·철회, 스코프·동의 변경, 외부 호출 0                                            |
| D08 안내·선택적 UX           | 플랫폼·Lead §§2–3,6, PRD §14; trial-expired 연락처 준비 중, Lead 목록 최근순·전화번호 표시                                                     | 실제 연락처/CTA, 선택적 담당자 배정, 동일 번호 최근 건 별도 표시 여부, 기존 all/course/student 외 공지 세그먼트 및 행정 설정 권한의 범위 | 승인된 연락처/타게팅·담당 범위, 독립 역할/학원 검증; 자동 병합/권한 확대 없음                                 |
| D09 약관·운영 초기화         | PRD §§5,14, OAuth 설계; auth/accept-terms, terms-gate, 기존 seed                                                                               | 약관·개인정보 문구·버전/철회, 실제 super_admin 초기 신원 및 bootstrap 절차                                                               | 버전별 동의, 철회·접근 경계, 실제 초기 계정 보호; 로컬 seed와 구별                                            |
| D10 비정상 금융 이력         | R13 B04 격리 재현: 고아 학생 청구/고아 청구 참조 수납의 기존 미표시, 대시보드와 목록 차이 및 음수·미확인 method·잘못된 날짜의 레거시 수납      | 원본 보존 전제로 고아/손상 관계 및 비정상 금액·출처·시각의 조회, 표시, 회계 집계 포함 여부 및 승인된 조정 방식. 임의 삭제·수정·누락 금지 | 원본 불변, 정상 이력/부분 수납/입금 출처 보존, 학원 격리, 결정된 목록·잔액·대시보드 계약 일치, 조정 승인 경계 |

D 항목의 확정되지 않은 세부 계약은 이 문서에서 설계하지 않는다. 특히 할인·카드 할부는 R5에서 보류한 계약이며, 부분 수납과 카드 할부는 다른 요구사항이다.

## 7. 외부 연동 원장(E)

| ID  | 근거·소스                                                                                        | 부족 및 선행조건                                                                                | 필요한 검증                                                                         |
| --- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| E01 | PRD §§4–5, OAuth 설계; auth.ts, auth-social.ts, terms-gate.ts, auth/sign-in, auth/accept-terms   | 실제 인증 DB/서비스 선택 및 OAuth 3종 등록, callback, secret, D04/D09. SQLite는 고정 mock       | 실제 계정 로그인/로그아웃, 세션·역할 분리, 동의, 초대 수락. 승인된 테스트 계정·환경 |
| E02 | PRD §§6.6,7.3; src/lib/server/banking, integrations-checklist.md                                 | 공식 은행 API 계약, 인증·키·콜백/서명·계좌 범위, 제공자 샌드박스, D06                           | API 오류·중복·재시도·만료·재조정·트라이얼 차단, 승인된 테스트 거래. 스크래핑 금지   |
| E03 | 이메일/SMS/알림 설계; invite-mail.ts, invite-sms.ts, parent-notify-email/sms/push.ts, p/settings | SMTP/SMS/Web Push 제공자/발신자/키/템플릿·실제 동의, D07/D09. 현재 로컬 알림 선호와 발송은 별개 | 모의/실발송 결과 구분, 실제 수신 동의·실패·재시도·trial 제한, 승인된 수신자만       |
| E04 | PRD §12 및 외부 연동 체크리스트                                                                  | 실제 계정 E2E, 운영 배포/환경 승인, 비밀값 안전 취급                                            | 격리 스테이징 실기, 독립 보안 검토, 사용자 승인 후 운영 확인                        |

외부 연동을 실시하지 않은 것은 로컬 수납·모의 입금·공지의 미구현을 의미하지 않는다. 외부 승인 없이 관련 작업을 자동 선택하지 않는다.

## 8. 명시적 범위 제외(F) 및 중복 금지

- 자동 청구·실제 카드 결제·할부 수납 스케줄러·자동 과금; R5의 기록/표시 범위만 유지.
- 보강 수정·감사 로그·캘린더 연동(2026-05-11 결정 로그). 출결 감사는 완료.
- 학생 계정 자동 생성, 학부모 자녀 자동 연결, 전화번호 엄격 일치/OTP, 자동 중복 병합, 학원 slug/커스텀 도메인, trial 자동 연장, Lead enrolled 별도 상태 추가. 승인 플랫폼·Lead 및 초대 설계의 제외 범위 유지.
- SQLite에서 실제 원장 계정 직접 생성 또는 권한 확대, 임의 토큰 수락, 임의 외부 발송 금지.
- MongoDB 제품 수정·배포, 운영 환경 변경 및 push/merge는 R9 범위 제외.
- 과거 결정 로그의 범위 제외라도 이후 사용자 승인으로 완료한 부분 수납, 타겟 공지 등은 현행 완료 계약이 우선한다. 이전 미구현 기록을 그대로 재사용하지 않는다.

### 이전 Goal 및 R1–R8 완료 증거

선행 Goal의 현행 계보에 포함된 구현 단위(짧은 SHA는 git log에서 확인): 637466d 학생, 786bd6d 강사, 8b7c25d 클래스, 531661b 수강, 5433bf9 학원 전환, 6ab0448 출결/감사, 33f17ef/61ec6d4/023c27c 보강, d30620f/bd81941 부모 연결, 8d3d4b2/f1480c6 포털·영수증, e4af90b/8e51ccd/1115f29 설정, 00ef519 대상별 공지, 790c988/6559ee0/64b387e 수납, 14106cf/aca06ff/903a303/5921e83/be296c3 입금, b8a04a5/9c80271/77924be/ab80347/057967e/dddecb0/25f5336 상담, 36b3ea8/1ed31c9/f9fb95b 초대 기록·차단, fd7f6ad/d1ed651/a5ea44f/e1458c7/a51c0a2 플랫폼, 0d023c2 반응형 내비.

| 회차 | 검증된 구현                                 | 커밋                                     |
| ---- | ------------------------------------------- | ---------------------------------------- |
| R1   | 정식 승인                                   | a958dfb558ef14516d7e5c01ed8a19cd5ce216f3 |
| R2   | 체험 승인 및 로컬 원장 초대 메타데이터      | e616ee49166a9232afe7cc1eb01579f4b2173dcf |
| R3   | 만료된 명시 선택의 스태프 접근 차단 및 안내 | 5b4ab2b9c188d8237e2a14c18199ccc1a64f94ce |
| R4   | 수납 이력 없는 미납 삭제                    | af9411d95c149729dfb1996150ad19d608f4dc78 |
| R5   | 납부기한 저장·표시                          | e5df23e08d4d13c51434117671efa7d5de6cc8c6 |
| R6   | 청구 설명 저장·표시                         | 269cb51731de8e2eba0a8827531173b6040dd988 |
| R7   | 강사 담당 반 대시보드                       | ead8f98693c3e176bdd5230fc5bda4ddeb7d1eca |
| R8   | 상위 스태프 미매칭·보강 대시보드            | 649acdaae3eb41bc2d6a75e69ae575d7d1976e0c |

현재 66개 시험 전체 통과. 기존 구현을 재작성하는 새 작업을 만들지 않는다. B/C의 국소적인 잔여 계약만 검증 및 구현 후보이다.

## 9. 다음 실행 순서 및 종료 기준

1. B01은 R10, B02는 R11, B03은 R12 완료. B04 R13 확정 범위 수정 완료, D10 결정 보류. B07은 R14, B08은 R15 완료. 기존 권한/학원 격리 및 SQLite 경계를 보존한다.
2. C01은 R16, C02는 R17 완료. C03은 로컬에서 구현 및 회귀 시험 완료. B05는 만료 안내 경계에 한해 로컬 구현·회귀 시험 완료.
3. D01–D10은 사용자 결정 전 구현하지 않으며, E01–E04는 승인·환경 조건 전 실행하지 않는다.
4. B06 현재 HEAD 로컬 통합 수락과 합성 데이터 검토 화면 준비 완료. 승인 필요한 항목은 D/E에 유지한다.
5. 이 원장은 감사의 산출물이지 모든 기능을 승인한 새 PRD가 아니다. 별도 계약 필요 항목은 결정 전 보류한다. 현재 제품 출시 완료 판정도 아니다.

## 10. 조사 영수증과 한계

| 조사                           | Dev MCP request ID                                                         |
| ------------------------------ | -------------------------------------------------------------------------- |
| 기준 HEAD/경로/PRD/계보        | 75995755-52e5-4a41-be1b-82c51be35a61                                       |
| 결정 로그 전·후반 및 과거 상태 | d12cb29d-f024-410b-a793-9d76d976fafc, 1192b1b8-4584-4af4-9cdd-bb8bab3783e1 |
| 승인 플랫폼·Lead 설계, hook    | a2578fbd-93f1-4a58-8754-5bf20c90b5ef                                       |
| 플랫폼/정산/인증               | 48d0cfd3-213c-43f3-9622-ffa7d7e912de                                       |
| 부모/소통/상담/설정            | a7b5c4cf-4687-49ab-bfea-07c731afcbad                                       |
| 실제 SQL/역할/라우트           | e905d632-7e83-41df-82c4-1cec9a470d15                                       |
| 설계 주요 절/플래그 상충/시험  | ac37751c-bc64-4f21-b7a5-40a77a4b6ab2, 4daac3e8-97e0-4bea-9a1f-a497828cb0ad |
| 실제 함수/부모/시험            | c238d288-d3c8-4211-a85c-54db4769fe0e                                       |
| 플랫폼/학생 초대/시험          | 8a0dc4ec-d652-4211-a85c-54db4769fe0e, 4aad8d16-5547-4642-9c72-5391cc71b995 |
| 수납/Lead/문의 표시            | 1fc70e39-10a2-4c05-86ed-972be87494b8, bd86bfe3-1427-4097-ad04-752513a05820 |

읽기 명령 814f5353-0aa8-496f-b46e-c9360a37d2f8은 exit 1, 반환 projection의 stdout 비어 있음. 원인 미확정, 좁은 읽기 명령으로 조사 지속. 실패 Experience df7b0502-e8fa-49a5-9085-f8585d9c0904, 후속 90e84db6-2f22-4cd9-88f0-7279835b5572.

PRD 전체 요구 범주를 분해하고 실제 관련 구현과 시험을 확인했다. 저장소 전체 모든 코드 행, 모든 설계서 모든 문장, 모든 실행 분기 및 브라우저 동작까지 전수 실기 검증한 것은 아니다. 미확정 사항은 D/E/B로 유지한다. 소스상 위험을 신규 실패 재현 완료로 표시하지 않는다. 이 회차는 문서만 변경하며 외부 연동, 제품 소스 수정, push, merge, 배포 또는 운영 변경을 하지 않는다.
