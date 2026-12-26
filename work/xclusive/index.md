---
layout: project
permalink: /work/xclusive/
title: 엑스클루시브 (Xclusive)
description: NFT 기반 유료 콘텐츠의 영상 처리와 접근 제어를 구축하고, 운영 중인 스트리밍 서비스를 EKS에서 ECS로 전환한 사례입니다.
outcome: 유료 스트리밍 접근 제어를 구축하고 EKS에서 ECS로 무중단 전환
related_posts:
  - url: /blog/cloudfront-signed-cookie/
    description: 엑스클루시브에 적용한 CloudFront Signed Cookie 접근 제어 구조를 설명합니다.
  - url: /blog/eks-to-ecs-migration/
    description: EKS에서 ECS로 무중단 이전할 때 고려하는 리소스 매핑과 트래픽 전환 방식을 설명합니다.
---

## 영상 한 편에 재생 권한 적용

엑스클루시브에서 백엔드 팀장으로 API와 데이터 모델을 설계했습니다. NFT(ERC721) 보유 여부를 확인한 다음, 플레이어가 요청하는 매니페스트와 화질별 세그먼트 전체에 재생 권한을 적용해야 했습니다.

Signed URL은 단일 파일에 적용하기 간단하지만, 이 구조에서는 매니페스트가 참조하는 여러 URL에 서명을 붙여야 합니다. CloudFront Signed Cookie를 사용하면 콘텐츠 경로에 하나의 권한 정책을 적용해 정적 매니페스트와 세그먼트를 그대로 제공할 수 있습니다. 쿠키 만료 시간과 적용 경로가 재생 동작에 맞아야 합니다.

<figure class="case-flow">
  <figcaption>영상 처리와 유료 재생 요청 경로</figcaption>
  <div class="case-flow__lane">
    <h3>영상 파일 준비</h3>
    <ol class="case-flow__steps" role="list">
      <li><strong>S3</strong><span>원본 영상 업로드</span></li>
      <li><strong>Lambda</strong><span>트랜스코딩 작업 요청</span></li>
      <li><strong>MediaConvert</strong><span>매니페스트와 세그먼트를 생성해 S3에 저장</span></li>
    </ol>
  </div>
  <div class="case-flow__lane">
    <h3>유료 영상 재생</h3>
    <ol class="case-flow__steps" role="list">
      <li><strong>백엔드 API</strong><span>NFT 보유 여부 확인 및 서명 쿠키 발급</span></li>
      <li><strong>플레이어</strong><span>쿠키를 담아 재생 파일 요청</span></li>
      <li><strong>CloudFront</strong><span>정책 검증 후 재생 파일 제공</span></li>
    </ol>
  </div>
</figure>

## 서비스 운영을 이어가며 ECS로 전환

운영 중인 서비스를 EKS에서 ECS로 중단 없이 이전해 인프라 운영 복잡도와 비용을 줄였습니다. EKS를 유지하면 기존 Kubernetes 배포 자산과 생태계를 계속 쓸 수 있습니다. ECS로 옮기면 클러스터와 애드온 업그레이드 부담이 줄어드는 대신, 기존 배포와 서비스 검색, 네트워크 설정을 ECS에 맞춰 다시 구성하는 작업이 필요합니다.

서비스 백엔드에서 Payletter와 인앱 결제를 연동하고, 환불 처리와 포인트 시스템도 구축했습니다.

## 다음 전환에서 볼 지표

재생 중 쿠키가 만료되거나 화질이 바뀌어도 권한이 있는 사용자가 다시 재생할 수 있는지 확인하겠습니다. 인프라 전환에서는 API 오류율과 응답 시간에 더해 실제 영상 재생 성공률을 보고, 전환을 중단할 기준을 정하겠습니다.
