---
layout: project
permalink: /work/kinderboard/
title: 킨더보드 (Kinderboard)
description: 교사 AI 어시스턴트의 백엔드와 배포 환경을 맡고, 프로젝트 관리와 서비스 배포를 자동화한 사례입니다.
related_posts:
  - url: /blog/github-slack-automation/
    description: GitHub 이슈 상태를 Slack 메시지에 반영하는 연동 방식을 설명합니다.
  - url: /blog/gitlab-ci-deploy-pipeline/
    description: GitHub Actions와 비교해 GitLab CI의 파이프라인 설정을 설명합니다.
---

## 해결할 문제

GitHub Projects와 Slack을 함께 쓰는 팀에서 프로젝트 진행 상황을 관리하고, 서비스를 변경할 때마다 배포해야 했습니다. 이 두 과정에서 반복되는 작업을 줄이는 것이 과제였습니다.

## 접근 방식

- **프로젝트 관리** — GitHub Projects와 Slack을 연동해 팀이 사용하는 프로젝트 관리 도구 사이의 반복 작업을 자동화했습니다.
- **서비스 배포** — GitLab CI/CD 파이프라인으로 서비스 배포를 자동화했습니다.
