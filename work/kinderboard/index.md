---
layout: project
permalink: /work/kinderboard/
title: 킨더보드 (Kinderboard)
description: 교사 AI 어시스턴트의 백엔드와 배포 환경을 맡고, 프로젝트 관리와 서비스 배포를 자동화한 사례입니다.
outcome: GitHub 이슈 상태를 Slack 원문에 반영하고 GitLab CI/CD로 배포 자동화
related_posts:
  - url: /blog/github-slack-automation/
    description: GitHub 이슈 상태를 Slack 메시지에 반영하는 연동 방식을 설명합니다.
  - url: /blog/gitlab-ci-deploy-pipeline/
    description: GitHub Actions와 비교해 GitLab CI의 파이프라인 설정을 설명합니다.
---

## Slack에서 이슈의 최신 상태를 확인하는 흐름

어린이집·유치원 교사용 AI 어시스턴트의 백엔드와 배포 환경을 맡으면서, GitHub Projects의 이슈 상태와 Slack에서 이어지는 팀 논의를 연결했습니다. 이슈가 닫혔을 때 Slack에 남은 원문도 갱신되면, 논의 중인 팀원이 최신 상태를 다시 찾아볼 일이 줄어듭니다.

이벤트마다 새 알림을 보내면 상태가 바뀐 이력은 채널에 남지만, 지금 상태를 확인하려면 여러 메시지를 읽어야 합니다. GitHub를 상태의 기준으로 두고 이슈에 대응하는 Slack 원문을 갱신하는 방식으로 연결했습니다. 이 방식은 이슈와 원문 메시지의 대응 관계를 유지해야 합니다.

<figure class="case-flow">
  <figcaption>이슈 상태가 Slack 원문에 반영되는 경로</figcaption>
  <ol class="case-flow__steps" role="list">
    <li><strong>GitHub 이슈</strong><span>상태 변경 이벤트 발생</span></li>
    <li><strong>연동 서버</strong><span>이벤트를 받아 대응하는 메시지 확인</span></li>
    <li><strong>Slack 원문</strong><span>이슈의 최신 상태로 갱신</span></li>
  </ol>
</figure>

## 배포 절차를 파이프라인으로 옮기기

서비스 배포는 GitLab CI/CD 파이프라인으로 자동화했습니다. 수동 배포는 사람이 단계마다 상황을 판단하기 쉽습니다. 파이프라인에서는 반복되는 절차를 같은 순서로 실행하고, 어느 단계에서 실패했는지 실행 이력으로 확인할 수 있습니다. 그만큼 배포 조건과 실패 시 처리 방식을 파이프라인에 명시하는 일이 중요해집니다.

## 실패한 자동화를 복구할 때

이슈 이벤트가 중복되거나 순서가 바뀌어 도착해도 Slack에 최신 상태가 남는지 확인할 가치가 있습니다. 원문이 삭제됐을 때의 처리와 배포 실패 후 안전하게 재실행할 수 있는 단계도 각각 점검할 항목입니다.
