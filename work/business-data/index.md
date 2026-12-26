---
layout: project
permalink: /work/business-data/
title: 사업 데이터 시각화 · 인프라 정리
description: 운영 DB에서 분석을 분리해 사업 지표를 시각화하고, 광고 트래킹 인프라 비용을 기존 대비 40% 이상 절감한 사례입니다.
outcome: 사업 지표를 대시보드로 제공하고 광고 트래킹 인프라 비용 40% 이상 절감
related_posts:
  - url: /blog/read-replica-etl-superset/
    description: Read Replica, 별도 집계 DB, Superset을 연결하는 구조와 증분 적재 시 고려할 점을 설명합니다.
---

## 운영 서비스와 분석 쿼리 분리

사업 지표를 보려면 결제와 가입자 데이터를 모아 집계해야 했습니다. Superset을 운영 DB에 바로 연결하면 대시보드를 빨리 열 수 있지만, 긴 기간을 집계할 때 서비스 요청과 DB 자원을 공유하게 됩니다. 운영 테이블이 바뀔 때마다 대시보드 쿼리도 영향을 받습니다.

팀장으로서 분석에 필요한 데이터는 MySQL Read Replica에서 읽고, ETL로 별도 분석 DB에 적재하는 구조를 맡았습니다. Superset의 조회 대상을 분석 DB로 제한하면 운영 스키마와 대시보드 사이에서 ETL이 변경을 흡수할 수 있습니다.

<figure class="case-flow">
  <figcaption>사업 지표가 대시보드에 전달되는 경로</figcaption>
  <ol class="case-flow__steps" role="list">
    <li><strong>Read Replica</strong><span>복제된 결제·가입자 데이터</span></li>
    <li><strong>ETL</strong><span>데이터 추출·변환·적재</span></li>
    <li><strong>분석 DB</strong><span>지표 조회용 별도 저장소</span></li>
    <li><strong>Superset</strong><span>분석 DB를 조회해 차트 표시</span></li>
  </ol>
</figure>

이 구조로 활성 사용자, 매출, 성별·연령별 사용자 분포를 조회할 수 있게 됐습니다. 대시보드의 집계 부하를 운영 DB에서 분리하는 대신, 데이터의 최신성은 복제 지연과 ETL 주기의 영향을 받고 분석 저장소도 따로 운영해야 합니다.

## 광고 트래킹 인프라 비용 절감

광고 트래킹 인프라는 구성을 분석한 뒤 오래된 인프라를 정리했습니다. 정리 후 해당 인프라 비용을 기존 대비 **40% 이상** 줄였습니다.

## 데이터가 늦거나 ETL이 실패할 때

다시 설계한다면 대시보드에 마지막 적재 시점을 표시하고, 복제 지연이 허용 범위를 넘을 때의 처리 기준을 먼저 정하겠습니다. 실패한 구간을 다시 적재했을 때 매출이나 사용자 수가 중복 집계되지 않는지도 검증하겠습니다.
