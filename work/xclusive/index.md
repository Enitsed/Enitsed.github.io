---
layout: project
permalink: /work/xclusive/
title: 엑스클루시브 (Xclusive)
description: NFT 기반 유료 콘텐츠의 영상 처리와 접근 제어를 구축하고, 운영 중인 스트리밍 서비스를 EKS에서 ECS로 전환한 사례입니다.
related_posts:
  - url: /blog/cloudfront-signed-cookie/
    description: 엑스클루시브에 적용한 CloudFront Signed Cookie 접근 제어 구조를 설명합니다.
  - url: /blog/eks-to-ecs-migration/
    description: EKS에서 ECS로 무중단 이전할 때 고려하는 리소스 매핑과 트래픽 전환 방식을 설명합니다.
---

## 해결할 문제

NFT(ERC721) 보유 여부로 유료 콘텐츠 접근 권한을 확인하고, 매니페스트와 여러 세그먼트로 구성된 영상도 재생할 수 있어야 했습니다. 서비스 운영을 이어가면서 배포 인프라의 복잡도와 비용을 줄이는 일도 맡았습니다.

## 접근 방식

- **영상 처리** — S3, Lambda, MediaConvert를 연결해 트랜스코딩을 자동화했습니다.
- **접근 제어** — NFT 보유 여부를 확인하고 CloudFront Signed Cookie를 발급해 콘텐츠 경로 아래의 매니페스트와 세그먼트에 접근하도록 구성했습니다.
- **인프라 전환** — 동작 중인 서비스를 EKS에서 ECS로 옮겼습니다.
