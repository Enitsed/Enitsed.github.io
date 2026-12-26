// Run with Node, Ruby and playwright-core available. No dependency in the Pages build.
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
const { chromium } = require('playwright-core');
const root = resolve(__dirname, '..');
const [timeline, skills, social] = JSON.parse(execFileSync('ruby', [
  '-ryaml', '-rjson', '-EUTF-8:UTF-8', '-e',
  'puts JSON.generate(ARGV.map { |f| YAML.safe_load_file(f) })',
  ...['timeline', 'skills', 'social'].map(name => resolve(root, '_data', name + '.yml'))
], { encoding: 'utf8' }));
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const email = social.find(s => s.name === 'Email').url;
const github = social.find(s => s.name === 'GitHub').url;
const web = 'https://enitsed.github.io';
const link = (href, label) => '<a href="' + esc(href) + '">' + esc(label) + '</a>';
const html = `<!doctype html><html lang="ko"><meta charset="utf-8">
<title>정슬기 · 백엔드 개발자 경력 이력서</title>
<style>
@page { size:A4; margin:0 }
* {box-sizing:border-box}
body {margin:0; color:#203149; font: 10pt/1.55 "Malgun Gothic", "Noto Sans CJK KR", sans-serif;
  word-break:keep-all; print-color-adjust:exact; -webkit-print-color-adjust:exact}
main {width:210mm; padding:14mm 16mm 12mm;}
header, footer, .title {display:flex; justify-content:space-between; align-items:baseline; gap:12px}
header {border-top:4px solid #175ac6; padding-top:17px; align-items:center}
h1,h2,h3,p {margin:0}
h1 {font-size:25pt; letter-spacing:-.04em; line-height:1.3}
h1 span {font: 500 13pt Arial; margin-left:8px;color:#536984;letter-spacing:0}
h2 {font-size:12.5pt; padding-bottom:7px; border-bottom:1.4px solid #adc0d6; margin-top:21px}
h2 span {font: bold 8pt Arial; letter-spacing:.14em; color:#175ac6; margin-left:8px}
h3 {font-size:10.6pt; letter-spacing:-.02em}
.role {font-size:10.2pt; color:#175ac6; margin-top:5px; font-weight:bold}
address {display:grid; font:9.4pt/1.6 Arial; text-align:right}
a {color:#124998; text-decoration:none}
.lead {margin:15px 0 5px; font-size:10.4pt; line-height:1.65}
section {display:grid;grid-template-columns:145px 1fr;gap:8px; padding:10px 0; border-bottom:1px solid #dbe4ef}
time {color:#175ac6; font:bold 9.1pt/1.75 Arial, "Malgun Gothic", sans-serif}
.title small {font-size:8.7pt; color:#435773; text-align:right}
section p {margin-top:2px;font-size:9.45pt; line-height:1.52; color:#34465d}
.skills {display:grid; grid-template-columns:1fr 1fr; gap:7px 24px; margin-top:11px}
.skills div {font-size:9pt; line-height:1.42}
.skills b {display:block; color:#175ac6; font-size:9.2pt; margin-bottom:1px}
footer {margin-top:20px; border-top:1.4px solid #adc0d6; padding-top:11px; font-size:9pt}
footer span {display:flex; gap:18px}
</style><main>
<header><div><h1>정슬기 <span>SeulGi Jeong</span></h1><p class="role">백엔드 개발자 · DevOps 팀장</p></div>
<address>${link(email, email.replace('mailto:', ''))}${link(github,github.replace('https://',''))}${link(web, 'enitsed.github.io')}</address></header>
<p class="lead">7년 넘게 서비스 API를 개발하고 AWS 인프라를 운영했습니다. 스트리밍 서비스를 중단 없이 EKS에서 ECS로 옮겼고, 광고 트래킹 인프라를 정리해 해당 비용을 40% 이상 줄였습니다.</p>
<h2>경력 <span>EXPERIENCE</span></h2>
${timeline.map(job => `<section><time>${esc(job.period)}</time><div><div class="title"><h3>${esc(job.org)}</h3><small>${esc(job.role)}</small></div><p>${esc(job.detail)}</p></div></section>`).join('')}
<h2>기술 <span>SKILLS</span></h2>
<div class="skills">${skills.map(group => `<div><b>${esc(group.group)}</b>${group.items.map(esc).join(' · ')}</div>`).join('')}</div>
<footer><b>대표 프로젝트</b><span>${link(web+'/work/kinderboard/', '킨더보드')}${link(web+'/work/business-data/', '사업 지표와 인프라 비용')}${link(web+'/work/xclusive/', '엑스클루시브')}</span></footer>
</main></html>`;

(async () => {
  const browser = await chromium.launch({channel: process.env.BROWSER_CHANNEL || 'msedge'});
  try {
    const page = await browser.newPage({viewport:{width:794,height:1123}});
    await page.setContent(html);
    await page.emulateMedia({media:'print'});
    const height = await page.locator('main').evaluate(el => el.getBoundingClientRect().height);
    if (height > 1122) throw new Error('Resume exceeds A4 height: ' + Math.ceil(height) + 'px');
    if (/\bundefined\b/.test(await page.locator('main').innerText())) throw new Error('Missing resume field');
    await page.pdf({path:resolve(root,'assets/resume.pdf'),preferCSSPageSize:true,printBackground:true,tagged:true});
    console.log('Rendered resume using ' + Math.ceil(height) + 'px of 1122px.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
