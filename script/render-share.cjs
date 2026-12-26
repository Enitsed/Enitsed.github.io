// Render the share preview with the same original artwork as the home page.
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { chromium } = require('playwright-core');
const images = resolve(__dirname, '../assets/img');
const art = readFileSync(resolve(images, 'data-pipeline.svg'), 'base64');

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    await page.setContent(`<!doctype html><html lang="ko"><meta charset="utf-8">
      <style>
        body { margin:0; color:#f1f5fc; background:#0b1120; font-family:Arial,"Malgun Gothic","Noto Sans CJK KR",sans-serif }
        header, footer { position:absolute; left:70px; right:70px; display:flex; align-items:center; justify-content:space-between }
        header { top:54px; color:#91beff; font: bold 26px Consolas,monospace }
        header span { font: 18px Arial; letter-spacing:3px; color:#a8bddd }
        main { position:absolute; left:70px; top:168px; z-index:1 }
        h1 { font-size:80px; margin:0 0 6px; letter-spacing:-3px; line-height:1.25 }
        em { font: 34px Arial; color:#93b6e9; letter-spacing:-.5px }
        p { margin:44px 0 0; font:bold 38px/1.22 Arial; letter-spacing:-1.4px }
        img { position:absolute; right:52px; top:117px; width:616px; border-radius:21px }
        footer { border-top:1px solid #344c68; padding-top:22px; bottom:48px; font-size:22px; color:#c3cee0 }
        footer b { color:#8db8ff; font-size:20px }
      </style>
      <header>seulgi.dev<span>ENGINEERING PORTFOLIO</span></header>
      <main><h1>정슬기</h1><em>SeulGi Jeong</em><p>Backend &amp; DevOps</p></main>
      <img src="data:image/svg+xml;base64,${art}" alt="">
      <footer>서비스 설계와 운영 경험을 기록합니다.<b>enitsed.github.io</b></footer>
    </html>`);
    await page.locator('img').evaluate(el => el.decode());
    await page.screenshot({ path: resolve(images, 'og-default.png') });
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
