---
layout: project
permalink: /work/business-data/
title: 사업 데이터 시각화 · 인프라 정리
description: 운영 DB에서 분석을 분리해 사업 지표를 시각화하고, 광고 트래킹 인프라 비용을 기존 대비 40% 이상 절감한 사례입니다.
related_posts:
  - url: /blog/read-replica-etl-superset/
    description: Read Replica, 별도 집계 DB, Superset을 연결하는 구조와 증분 적재 시 고려할 점을 설명합니다.
---

## 해결할 문제

결제와 가입자 데이터를 사업 지표로 볼 수 있어야 했습니다. 대시보드의 집계 쿼리를 운영 DB에서 직접 실행하면 서비스 요청과 자원을 공유하게 됩니다. 오래된 광고 트래킹 인프라의 비용도 함께 검토했습니다.

## 접근 방식

- **분석 경로 분리** — MySQL Read Replica에서 데이터를 추출해 ETL로 별도 DB에 적재했습니다. Apache Superset은 별도 DB에서 지표를 조회하도록 구성했습니다.
- **비용 절감** — 광고 트래킹 인프라 구성을 분석하고 오래된 인프라를 정리했습니다.
