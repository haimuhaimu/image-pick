import {test,expect} from '@playwright/test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {generateDemo} from '../scripts/demo.mjs';
import {loadAlbum} from '../src/manifest.mjs';
import {createAlbumServer} from '../src/server.mjs';
import {png} from './fixtures.mjs';

let directory,manifestPath,server,base,loaded,manifest;
async function start(port=0) {
  loaded=await loadAlbum(manifestPath);
  server=createAlbumServer({...loaded,reviewsDirectory:join(directory,'private-reviews')});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  base=`http://127.0.0.1:${server.address().port}`;
}
async function stop() {
  if (!server) return;
  const closing=server;
  server=null;
  await new Promise((resolve,reject)=>{closing.close(error=>error ? reject(error) : resolve());closing.closeAllConnections();});
}
async function ready(page) {
  await page.goto(base);
  await expect(page.locator('#currentImage')).toBeVisible();
}
async function select(page,id) {
  await page.locator('#overviewButton').click();
  await page.locator(`[data-photo-id="${id}"].grid-photo`).click();
  await expect(page.locator('#photoCode')).toHaveText(id);
  await expect(page.locator('#currentImage')).toBeVisible();
}
async function exported(page) {
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'导出草稿',exact:true}).click();
  const download=await downloadPromise;
  return JSON.parse(await readFile(await download.path(),'utf8'));
}
async function receipt(request) {
  const response=await request.get(`${base}/api/album`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()).receipt;
}
test.beforeEach(async()=>{
  directory=await mkdtemp(join(tmpdir(),'image-pick-browser-'));
  manifestPath=await generateDemo(directory);
  manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  await start();
});
test.afterEach(async()=>{
  await stop();
  if (directory) await rm(directory,{recursive:true,force:true});
});

async function circleArea(page,box) {
  const tool=page.locator('#annotateButton');
  await expect(tool).toBeEnabled();
  await tool.click();
  const rect=await page.locator('#currentImage').boundingBox();
  const [left,top,right,bottom]=box;
  await page.mouse.move(rect.x+rect.width*left,rect.y+rect.height*top);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*right,rect.y+rect.height*bottom,{steps:5});
  await page.mouse.up();
}

test('a multiline imported note cannot blur another annotation or turn typing into verdict shortcuts',async({page})=>{
  await ready(page);
  const draft=await exported(page);
  const first={box:[.1,.2,.3,.4],note:'one\r\ntwo'};
  Object.assign(draft.photos[0],{annotations:[first,{box:[.6,.6,.8,.8],note:''}],annotationsUpdatedAt:null});
  await page.getByText('找回导出的反馈',{exact:true}).click();
  const picker=page.waitForEvent('filechooser');
  await page.locator('#importButton').click();
  await (await picker).setFiles({name:'draft.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(draft))});
  const second=page.getByRole('textbox',{name:'标注 2 的修改意见'});
  await second.click();
  await page.keyboard.type('x3');
  const row=(await exported(page)).photos[0];
  expect(row.localVerdict).toBeNull();
  expect(row.annotations[1].note).toBe('x3');
  expect(row.annotations[0]).toEqual(first);
});

test('switching to another comment disarms redraw before the next image gesture',async({page})=>{
  await ready(page);
  const notes=page.locator('#annotationList textarea');
  await circleArea(page,[.2,.3,.4,.4]);
  await notes.first().fill('first');
  await circleArea(page,[.65,.7,.8,.85]);
  await notes.last().fill('second');
  const before=(await exported(page)).photos[0];
  const redraw=page.getByRole('button',{name:'重画标注 1'});
  const viewport=page.locator('#currentViewport');
  for(const destination of [page.getByRole('button',{name:'标注 2',exact:true}),notes.last()]) {
    await redraw.click();
    await destination.click();
    await viewport.click();
    expect((await exported(page)).photos[0]).toEqual(before);
    await expect(page.locator('#annotateButton')).toHaveAttribute('aria-pressed','false');
  }
  await redraw.click();
  // Click the visible number itself: a disabled hit target would pass the
  // pointer through to the image, silently moving the wrong mark.
  const pin=await page.getByRole('button',{name:'查看标注 2'}).boundingBox();
  await page.mouse.click(pin.x+pin.width/2,pin.y+pin.height/2);
  expect((await exported(page)).photos[0]).toEqual(before);
  await expect(page.locator('.annotation-row.active textarea')).toHaveValue('second');
  await redraw.click();
  await expect(page.locator('.annotation-row.active textarea')).toHaveValue('first');
  await viewport.click();
  await page.reload();
  await expect(notes.first()).toHaveValue('first');
  const after=(await exported(page)).photos[0];
  expect(after.annotations[0].box).not.toEqual(before.annotations[0].box);
  expect(after.annotations[1]).toEqual(before.annotations[1]);
});

test('圈选 keeps each comment on its own pixels, photo and exact submitted version',async({page,request})=>{
  await ready(page);
  const image=page.locator('#currentImage'), rings=page.locator('#currentViewport .annotation-ring');
  const notes=page.locator('#annotationList textarea');
  await page.locator('#note').fill('整图意见');
  await page.locator('#zoomIn').click();
  await circleArea(page,[.65,.53,.31,.23]);
  await expect(notes.first()).toBeFocused();
  await page.keyboard.type('Detail 1');
  await circleArea(page,[.66,.65,.80,.82]);
  await expect(notes).toHaveCount(2);
  await notes.last().fill('第二处 <em>不要渲染</em>');
  const draft=(await exported(page)).photos[0];
  expect(draft.localVerdict).toBeNull();
  expect(draft.note).toBe('整图意见');
  expect(draft.annotations.map(mark=>mark.note)).toEqual(['Detail 1','第二处 <em>不要渲染</em>']);
  [.31,.23,.65,.53].forEach((v,i)=>expect(draft.annotations[0].box[i]).toBeCloseTo(v,2));
  await page.locator('#nextButton').click();
  await expect(rings).toHaveCount(0);
  await page.locator('#previousButton').click();
  await page.locator('#compareButton').click();
  await expect(page.locator('#referenceViewport .annotation-ring')).toHaveCount(0);
  await expect(rings).toHaveCount(2);
  const displayed=await image.boundingBox(), ring=await rings.first().boundingBox();
  expect((ring.x-displayed.x)/displayed.width).toBeCloseTo(.31,2);
  expect((ring.y-displayed.y)/displayed.height).toBeCloseTo(.23,2);
  expect(ring.width/displayed.width).toBeCloseTo(.34,2);
  expect(ring.height/displayed.height).toBeCloseTo(.30,2);
  await page.locator('[data-verdict=rework]').click();
  await page.locator('#submitButton').click();
  await expect(page.locator('#handoffButton')).toBeEnabled();
  const saved=await receipt(request);
  expect(saved.photos[0].annotations).toEqual(draft.annotations);
  expect(saved.photos[1]).not.toHaveProperty('annotations');
  await page.reload();
  await expect(notes.first()).toHaveValue('Detail 1');
  await notes.first().fill('新意见');
  await expect(page.locator('#handoffButton')).toBeDisabled();
  await page.getByRole('button',{name:'删除标注 1'}).click();
  await expect(notes).toHaveCount(1);
  await expect(notes.first()).toHaveValue('第二处 <em>不要渲染</em>');
  await page.reload();
  await expect(rings).toHaveCount(1);
  expect(await receipt(request)).toEqual(saved);
});

for(const [width,height] of [[844,390],[740,360],[736,414]]) {
  test(`圈选 one-finger touch draws instead of swiping; rotate and advance once at ${width}×${height}`,async({browser})=>{
    const ctx=await browser.newContext({viewport:{width:height,height:width},hasTouch:true,isMobile:true,colorScheme:'dark'});
    try {
      const page=await ctx.newPage();
      await ready(page);
      const image=page.locator('#currentImage');
      const first=await image.getAttribute('data-photo-id');
      await page.locator('#annotateButton').tap();
      const rect=await image.boundingBox();
      const session=await ctx.newCDPSession(page);
      const touch=(type,...points)=>session.send('Input.dispatchTouchEvent',{type,
        touchPoints:points.map(([x,y],i)=>({x:rect.x+x*rect.width,y:rect.y+y*rect.height,id:i+1}))});
      await touch('touchStart',[.8,.38]);
      await touch('touchMove',[.5,.4]);
      await touch('touchMove',[.2,.44]);
      // Finish the stroke at rest, not with a fling that can consume the next tap.
      // Hold before lifting, past Chromium's 80 ms kAssumePointerUpStoppedTimeMs.
      await page.waitForTimeout(100);
      await touch('touchEnd');
      await expect(image).toHaveAttribute('data-photo-id',first);
      const input=page.locator('#annotationList textarea');
      await expect(input).toBeFocused();
      await input.fill('只改这里');
      await page.setViewportSize({width,height});
      // Auto-scrolling during tap would hide a control stranded below the fold.
      const next=page.locator('#nextButton');
      await expect(next).toBeInViewport({ratio:.99,timeout:1500});
      await expect(page.locator('#compareButton')).toBeInViewport({ratio:.99,timeout:1500});
      await expect(input).toBeInViewport({ratio:.95,timeout:1500});
      await expect(input).toBeFocused();
      await expect(image).toBeInViewport({ratio:.99});
      await expect(page.locator('.annotation-ring')).toBeInViewport({ratio:.95});
      await expect(input).toHaveValue('只改这里');
      // If the tap times out in CI, distinguish a missed target from a click that did not advance.
      const delivery=await page.evaluateHandle(()=>{
        const events=[];
        for(const type of ['pointerdown','pointercancel','pointerup','click']) {
          document.addEventListener(type,e=>events.push([type,e.target.id||e.target.nodeName,e.isTrusted]),{capture:true,passive:true,once:true});
        }
        return events;
      });
      try {
        // In CI, back-to-back touch events sometimes produced down/up but no click.
        // Use the drawing session for a single touch spanning a rendered frame.
        await expect(next).toBeEnabled();
        const point=await next.evaluate(button=>{
          const box=button.getBoundingClientRect();
          const x=box.left+box.width/2,y=box.top+box.height/2;
          if(!button.contains(document.elementFromPoint(x,y)))throw new Error('Next is obscured');
          return {x,y,id:1};
        });
        await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        await touch('touchEnd');
        await expect(image).toHaveAttribute('data-photo-id','arch');
        expect(await delivery.jsonValue()).toContainEqual(['click','nextButton',true]);
      } catch(error) {
        console.error('Next tap events:',await delivery.jsonValue());
        throw error;
      }
      await expect(image).toBeInViewport({ratio:.99});
      await expect(input).toHaveCount(0);
      await page.locator('#previousButton').tap({scroll:'none'});
      await expect(image).toHaveAttribute('data-photo-id',first);
      await expect(input).toHaveValue('只改这里');
    } finally {await ctx.close();}
  });
}

test('圈选 tap near an image corner includes the requested pixel in the saved ellipse',async({page})=>{
  await ready(page);
  await page.locator('#annotateButton').click();
  const r=await page.locator('#currentImage').boundingBox();
  await page.mouse.click(r.x+3,r.y+3);
  const [l,t,right,b]=(await exported(page)).photos[0].annotations[0].box;
  const dx=(2*3/r.width-l-right)/(right-l), dy=(2*3/r.height-t-b)/(b-t);
  expect(dx*dx+dy*dy).toBeLessThanOrEqual(1);
});

test('an older server cannot consume an annotated submission ID before a safe retry',async({page,request})=>{
  await ready(page);
  await circleArea(page,[.4,.3,.6,.5]);
  const input=page.locator('#annotationList textarea');
  await input.fill('original fix');
  // Simulate a server restart on the same port with the old bootstrap format.
  await page.route('**/api/album',async route=>{
    const response=await route.fetch();
    const {album,token,receipt}=await response.json();
    await route.fulfill({response,json:{album,token,receipt}});
  },{times:1});
  await page.locator('#submitButton').click();
  await expect(page.locator('#submitButton')).toBeEnabled();
  expect(await receipt(request)).toBeNull();
  await expect(page.locator('#submissionStatus')).toContainText('局部标注');
  await input.fill('later draft');
  await page.reload();
  await expect(page.locator('#submitButton')).toHaveText('重试提交');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submitButton')).toHaveText('提交评价');
  expect((await receipt(request)).photos[0].annotations[0].note).toBe('original fix');
  await expect(input).toHaveValue('later draft');
});

test('圈选 cancellation, letterbox and a mid-drag photo switch do not create marks',async({page})=>{
  await ready(page);
  const tool=page.locator('#annotateButton');
  await expect(tool).toBeEnabled();
  await tool.click();
  const rect=await page.locator('#currentImage').boundingBox();
  const x=rect.x+45,y=rect.y+65;
  async function drag(from){
    await page.mouse.move(from,y);
    await page.mouse.down();
    await page.mouse.move(x+80,y+86);
  }
  await drag(rect.x-20);await page.mouse.up();
  await drag(x);await page.keyboard.press('Escape');await page.mouse.up();
  await expect(tool).toHaveAttribute('aria-pressed','false');
  await tool.click();
  await drag(x);await page.keyboard.press('ArrowRight');await page.mouse.up();
  await expect(page.locator('#photoCode')).toHaveText('arch');
  expect((await exported(page)).photos.every(row=>!row.annotations)).toBe(true);
});

test('old-page downloads refuse a replacement snapshot without losing the draft or receipt',async({page,request},testInfo)=>{
  await ready(page);
  const oldAlbum=loaded.album,photo=oldAlbum.photos[0];
  const imageFile=join(directory,manifest.photos[0].file);
  const oldBytes=await readFile(imageFile);
  await page.locator('[data-verdict="rework"]').click();
  await page.locator('#note').fill('Original submitted feedback');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const oldReceipt=await receipt(request);
  await page.locator('#note').fill('Keep this unsent draft with the original version');
  const before=await exported(page);
  const port=server.address().port;
  await stop();
  await writeFile(imageFile,png(9,9));
  await start(port);
  expect(loaded.album.manifestDigest).not.toBe(oldAlbum.manifestDigest);
  const downloads=[];
  page.on('download',download=>downloads.push(download));
  await page.locator('#downloadImage').click();
  await expect(page.locator('#downloadStatus')).toContainText('未保存');
  await expect(page.locator('#downloadStatus')).toContainText('版本');
  expect(downloads).toHaveLength(0);
  await expect(page.locator('#note')).toHaveValue(before.photos[0].note);
  const after=await exported(page);
  expect(after.photos).toEqual(before.photos);
  expect(after.manifestDigest).toBe(oldAlbum.manifestDigest);
  expect(await receipt(request)).toBeNull();
  await page.setViewportSize({width:390,height:844});
  await page.locator('#downloadImage').scrollIntoViewIfNeeded();
  await page.screenshot({path:testInfo.outputPath('stale-download-mobile.png')});

  await page.goto(base);
  await expect.poll(()=>page.locator('#currentImage').evaluate(image=>image.naturalWidth)).toBe(9);
  const downloadPromise=page.waitForEvent('download');
  await page.locator('#downloadImage').click();
  const download=await downloadPromise;
  expect(download.suggestedFilename()).toBe(`${photo.id}.png`);
  expect(await readFile(await download.path())).toEqual(png(9,9));
  await expect(page.locator('#downloadStatus')).toContainText('已交给浏览器保存');

  await stop();
  await writeFile(imageFile,oldBytes);
  await start(port);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue(before.photos[0].note);
  expect(await receipt(request)).toEqual(oldReceipt);
});

test('a delayed download stays bound to the clicked photo while the reviewer moves on',async({page},testInfo)=>{
  await ready(page);
  const first=loaded.album.photos[0],second=loaded.album.photos[1];
  const expected=Buffer.from(loaded.images.get(first.id).bytes);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  await page.route(`${base}${first.url}`,async route=>{await gate;await route.continue();});
  try {
    const downloadPromise=page.waitForEvent('download');
    await page.locator('#downloadImage').click();
    await expect(page.locator('#downloadStatus')).toContainText(`正在读取 ${first.code}`);
    await page.locator('#nextButton').click();
    await expect(page.locator('#photoCode')).toHaveText(second.id);
    await page.locator('#note').fill('Keep this second-photo draft');
    release();
    const download=await downloadPromise;
    expect(download.suggestedFilename()).toBe(`${first.id}.png`);
    expect(await readFile(await download.path())).toEqual(expected);
    await expect(page.locator('#downloadStatus')).toContainText(`${first.code} 的本版原图已交给浏览器保存`);
    await expect(page.locator('#note')).toHaveValue('Keep this second-photo draft');
    await page.locator('#downloadStatus').scrollIntoViewIfNeeded();
    await page.screenshot({path:testInfo.outputPath('pinned-download-desktop.png')});
  } finally {release();}
});

test('explicit submission unlocks a pinned AI handoff; edits and imported data remain drafts',async({page,request},testInfo)=>{
  await ready(page);
  await expect(page.locator('#handoffButton')).toBeDisabled();
  await page.locator('[data-issue="details"]').click();
  await expect(page.locator('#verdictText')).toContainText('未标记');
  await page.locator('[data-verdict="rework"]').click();
  await page.locator('#note').fill('保留构图，只修边缘；$(不是可执行指令)');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const saved=await receipt(request);
  expect(saved.photos[0].issueTags).toEqual(['details']);
  await expect(page.locator('#handoffButton')).toBeEnabled();
  await page.locator('#handoffButton').click();
  await expect(page.locator('#handoffText')).toBeVisible();
  const handoffText=await page.locator('#handoffText').inputValue();
  expect(handoffText).toContain(saved.submissionId);
  expect(handoffText).toContain(loaded.album.manifestDigest);
  expect(handoffText).not.toContain('$(不是可执行指令)');
  const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../bin/image-pick.mjs',import.meta.url)),'handoff',manifestPath,'--submission',saved.submissionId,'--digest',loaded.album.manifestDigest,'--reviews',join(directory,'private-reviews')]);
  const handoff=JSON.parse(stdout);
  expect(handoff.targets).toHaveLength(1);
  expect(handoff.targets[0].id).toBe(loaded.album.photos[0].id);
  expect(handoff.targets[0].sha256).toBe(loaded.album.photos[0].sha256);
  expect(handoff.targets[0].feedback.note).toBe(saved.photos[0].note);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw new Error('blocked for fallback test');}}}));
  await page.locator('#copyHandoff').click();
  await expect(page.locator('#copyStatus')).toContainText('手动复制');
  await page.screenshot({path:testInfo.outputPath('handoff-desktop.png')});
  await page.locator('#closeHandoff').click();
  await page.locator('[data-issue="color"]').click();
  await expect(page.locator('#handoffButton')).toBeDisabled();
  await expect(page.locator('#submissionStatus')).toContainText('尚未提交');
  const draft=await exported(page);
  draft.photos[0].note='不应覆盖';
  draft.photos[1].note='导入给下一张的修改意见';
  draft.photos[1].noteUpdatedAt=new Date().toISOString();
  await page.getByText('找回导出的反馈',{exact:true}).click();
  const chooserPromise=page.waitForEvent('filechooser');
  await page.locator('#importButton').press('Enter');
  const chooser=await chooserPromise;
  await chooser.setFiles({name:'feedback.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(draft))});
  await expect(page.locator('#importStatus')).toContainText('补入 1 张');
  await expect(page.locator('#note')).toHaveValue('保留构图，只修边缘；$(不是可执行指令)');
  await select(page,loaded.album.photos[1].id);
  await expect(page.locator('#note')).toHaveValue('导入给下一张的修改意见');
  await expect(page.locator('#handoffButton')).toBeDisabled();
  expect((await receipt(request)).submissionId).toBe(saved.submissionId);
  const wrong={...draft,manifestDigest:'0'.repeat(64)};
  await page.locator('#importFile').setInputFiles({name:'wrong.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(wrong))});
  await expect(page.locator('#importStatus')).toContainText('未导入');
  await expect(page.locator('#note')).toHaveValue('导入给下一张的修改意见');
  await page.locator('#importFile').setInputFiles([]);
  await expect(page.locator('#note')).toHaveValue('导入给下一张的修改意见');
});

test('import changing the filtered current image resets the next image to full view',async({page})=>{
  await ready(page);
  await page.locator('#statusFilter').selectOption('unreviewed');
  await page.locator('#zoomIn').click();
  expect(parseFloat(await page.locator('#zoomValue').innerText())).toBeGreaterThan(1);
  const draft=await exported(page);
  draft.photos[0].localVerdict='selected';
  draft.photos[0].statusUpdatedAt=new Date().toISOString();
  await page.locator('#importFile').setInputFiles({name:'feedback.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(draft))});
  await expect(page.locator('#photoCode')).toHaveText(loaded.album.photos[1].id);
  await expect(page.locator('#zoomValue')).toHaveText('1×');
});

test('the same backup file remains retryable after a conflict blocks its first selection',async({page,context,request},testInfo)=>{
  await ready(page);
  await page.locator('#note').fill('Original submitted opinion');
  await page.locator('[data-verdict="selected"]').click();
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const saved=await receipt(request);
  await page.locator('#note').fill('This page has a newer opinion to preserve');
  const local=await exported(page),backup=structuredClone(local);
  backup.photos[0].note='A backup must not overwrite this page';
  backup.photos[1].note='Recover this untouched row after resolving the conflict';
  backup.photos[1].noteUpdatedAt='2026-12-04T01:00:00.000Z';
  const backupPath=join(directory,'same-backup.json');
  await writeFile(backupPath,JSON.stringify(backup));
  const other=await context.newPage();
  try {
    await ready(other);
    await page.getByText('找回导出的反馈',{exact:true}).click();
    const firstChooserPromise=page.waitForEvent('filechooser');
    await page.locator('#importButton').click();
    const firstChooser=await firstChooserPromise;
    // The picker was already open when another real tab changed the draft.
    await other.locator('#note').fill('A different opinion from the other tab');
    await expect(page.locator('#conflictBanner')).toBeVisible();
    await firstChooser.setFiles(backupPath);
    await expect(page.locator('#importStatus')).toContainText('未导入');
    expect((await exported(page)).photos).toEqual(local.photos);
    expect(await receipt(request)).toEqual(saved);
    await expect(page.locator('#conflictBanner')).toBeVisible();

    await page.locator('#keepLocal').click();
    await expect(page.locator('#conflictBanner')).toBeHidden();
    const retryChooserPromise=page.waitForEvent('filechooser');
    await page.locator('#importButton').click();
    const retryChooser=await retryChooserPromise;
    // Use the identical on-disk path: replacing it with an in-memory upload
    // would hide the browser's same-file cancellation behavior.
    await retryChooser.setFiles(backupPath);
    await expect(page.locator('#importStatus')).toContainText('补入 1 张');
    const recovered=await exported(page);
    expect(recovered.photos[0]).toEqual(local.photos[0]);
    expect(recovered.photos[1]).toEqual(backup.photos[1]);
    expect(recovered.photos.slice(2)).toEqual(local.photos.slice(2));
    expect(recovered.draft).toBe(true);expect(recovered.submittedAt).toBeNull();
    expect(await receipt(request)).toEqual(saved);
    await expect(page.locator('#note')).toHaveValue('This page has a newer opinion to preserve');
    await expect(page.locator('#handoffButton')).toBeDisabled();
    await expect(page.locator('#submissionStatus')).toContainText('尚未提交');
    await page.locator('.import-section').scrollIntoViewIfNeeded();
    await page.screenshot({path:testInfo.outputPath('same-backup-after-conflict.png')});
  } finally {await other.close();}
});

test('source, previous and reference comparisons remain clear in desktop and narrow touch layouts',async({page,browser},testInfo)=>{
  await stop();
  manifest.photos[0].comparisons={source:'arch',previous:'triangle',reference:'reference'};
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start();
  await ready(page);
  await page.locator('#compareButton').click();
  await page.locator('#comparisonRole').selectOption('previous');
  await expect(page.locator('#referenceCaption')).toHaveText('上一版 / triangle');
  await page.locator('#comparisonRole').selectOption('source');
  await expect(page.locator('#referenceCaption')).toHaveText('来源图 / arch');
  await page.screenshot({path:testInfo.outputPath('roles-desktop.png')});
  const mobile=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true,colorScheme:'dark',reducedMotion:'reduce'});
  try {
    const touch=await mobile.newPage();
    await ready(touch);
    await touch.locator('#compareButton').tap();
    await touch.locator('#comparisonRole').selectOption('previous');
    await expect(touch.locator('#referenceCaption')).toHaveText('上一版 / triangle');
    await touch.locator('[data-issue="composition"]').tap();
    await touch.locator('[data-verdict="rework"]').tap();
    await touch.locator('#submitButton').tap();
    await expect(touch.locator('#handoffButton')).toBeEnabled();
    await touch.screenshot({path:testInfo.outputPath('roles-mobile-dark.png'),fullPage:true});
    await touch.locator('#handoffButton').tap();
    await expect(touch.locator('#handoffText')).toBeVisible();
    await touch.screenshot({path:testInfo.outputPath('handoff-mobile-dark.png')});
    expect(await touch.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
    await touch.locator('#closeHandoff').tap();
    await select(touch,'reference');
    await expect(touch.locator('#compareButton')).toBeDisabled();
    await expect(touch.locator('#comparisonRole')).toBeHidden();
  } finally { await mobile.close(); }
});

test('neutral dynamic album shows full images, focus, reference, keyboard and desktop/mobile layouts',async({page},testInfo)=>{
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await ready(page);
  await expect(page).toHaveTitle('ImagePick · 选片台');
  await expect(page.locator('.thumb')).toHaveCount(loaded.album.photos.length);
  for (const photo of loaded.album.photos) {
    await select(page,photo.id);
    const image=await page.locator('#currentImage').boundingBox();
    const viewport=await page.locator('#currentViewport').boundingBox();
    expect(image.x).toBeGreaterThanOrEqual(viewport.x-1);
    expect(image.y).toBeGreaterThanOrEqual(viewport.y-1);
    expect(image.x+image.width).toBeLessThanOrEqual(viewport.x+viewport.width+1);
    expect(image.y+image.height).toBeLessThanOrEqual(viewport.y+viewport.height+1);
  }
  const focused=loaded.album.photos.find(photo=>photo.faceBox && photo.seedId);
  expect(focused).toBeTruthy();
  await select(page,focused.id);
  await page.locator('#faceButton').click();
  expect(parseFloat(await page.locator('#zoomValue').innerText())).toBeGreaterThan(1);
  await page.locator('#compareButton').click();
  await expect(page.locator('#referenceImage')).toBeVisible();
  await expect(page.locator('#referenceCaption')).toContainText(focused.seedId);
  await page.screenshot({path:testInfo.outputPath('desktop-focus-compare.png')});
  await page.locator('#fitButton').click();
  await page.locator('#note').fill('文字输入不会切换图片');
  await page.locator('#note').press('ArrowRight');
  await expect(page.locator('#photoCode')).toHaveText(focused.id);
  const noFocus=loaded.album.photos.find(photo=>!photo.faceBox);
  await select(page,noFocus.id);
  await expect(page.locator('#faceButton')).toBeDisabled();
  await page.locator('#currentCaption').click();
  await page.keyboard.press('f');
  await expect(page.locator('#zoomValue')).toHaveText('1×');
  const baseline=loaded.album.photos.find(photo=>photo.baseline === 'selected');
  await select(page,baseline.id);
  await expect(page.locator('#baselineLabel')).toContainText('已精选');
  await expect(page.locator('[data-verdict="selected"]')).toHaveAttribute('aria-pressed','false');
  await expect(page.locator('#verdictText')).toContainText('未标记');
  await page.locator('#themeButton').click();
  await page.screenshot({path:testInfo.outputPath('desktop-dark.png')});
  await page.setViewportSize({width:390,height:844});
  await expect(page.locator('#submitButton')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.screenshot({path:testInfo.outputPath('mobile-dark.png'),fullPage:true});
  await select(page,focused.id);
  await page.locator('#compareButton').click();
  await expect(page.locator('#referenceImage')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.locator('#themeButton').click();
  await page.screenshot({path:testInfo.outputPath('mobile-light-compare.png'),fullPage:true});
  expect(errors).toEqual([]);
});

test('partial submission is acknowledged on disk, restores without browser draft, and text remains inert',async({page,browser,request})=>{
  await stop();
  manifest.title='<img src=x onerror="window.imagePickXss=1">';
  manifest.photos[0].title='<script>window.imagePickXss=2</script>';
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start();
  await ready(page);
  await expect(page.locator('#albumTitle')).toHaveText(manifest.title);
  await expect(page.locator('#photoTitle')).toHaveText(manifest.photos[0].title);
  await page.locator('#note').fill('<img src=x onerror="window.imagePickXss=3">');
  await page.locator('[data-verdict="rework"]').click();
  await page.getByRole('button',{name:'提交评价',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'已提交'})).toBeVisible();
  const saved=await receipt(request);
  expect(saved.photos).toHaveLength(loaded.album.photos.length);
  expect(saved.photos[0].localVerdict).toBe('rework');
  expect(saved.photos.slice(1).every(photo=>photo.localVerdict === null)).toBeTruthy();
  expect(saved.photos[0].note).toBe('<img src=x onerror="window.imagePickXss=3">');
  expect(saved.projectRegistryModified).toBe(false);
  expect(await page.evaluate(()=>window.imagePickXss)).toBeUndefined();
  const clean=await browser.newContext();
  try {
    const restored=await clean.newPage();
    await ready(restored);
    await expect(restored.locator('#note')).toHaveValue(saved.photos[0].note);
    await expect(restored.getByRole('status').filter({hasText:'已提交'})).toBeVisible();
  } finally {await clean.close();}
});

test('a lost response retries the exact snapshot while later edits stay unsubmitted and exportable',async({page,request})=>{
  await ready(page);
  const calls=[];
  page.on('request',req=>{if(req.url().endsWith('/api/feedback')) calls.push(req.postDataJSON());});
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  let stored;
  const storedPromise=new Promise(resolve=>{stored=resolve;});
  // Fault injection drops only the response: the actual backend still validates and stores it.
  await page.route('**/api/feedback',async route=>{
    const response=await route.fetch();
    expect(response.ok()).toBeTruthy();
    stored();
    await held;
    await route.abort('failed');
  },{times:1});
  await page.locator('#note').fill('Snapshot sent first');
  await page.getByRole('button',{name:'提交评价',exact:true}).click();
  await storedPromise;
  await page.locator('#note').fill('Newer edit while request is in flight');
  release();
  await expect(page.locator('#submissionStatus')).toContainText('未确认');
  expect((await receipt(request)).photos[0].note).toBe('Snapshot sent first');
  const backup=await exported(page);
  expect(backup.draft).toBe(true);
  expect(backup.submittedAt).toBeNull();
  expect(backup.photos[0].note).toBe('Newer edit while request is in flight');
  await page.getByRole('button',{name:'重试提交',exact:true}).click();
  await expect(page.locator('#submissionStatus')).toContainText('尚未提交');
  expect(calls[1]).toEqual(calls[0]);
  await expect(page.locator('#note')).toHaveValue('Newer edit while request is in flight');
  await page.getByRole('button',{name:'提交评价',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'已提交'})).toBeVisible();
  expect(calls[2].submissionId).not.toBe(calls[0].submissionId);
  expect((await receipt(request)).photos[0].note).toBe('Newer edit while request is in flight');
});

test('a server-rejected oversized snapshot can be corrected and submitted with a new identity',async({page,request},testInfo)=>{
  await stop();
  const source=manifest.photos[0];
  manifest.photos=Array.from({length:180},(_,index)=>({...source,id:`synthetic-${index}`,referenceId:undefined}));
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start();
  await ready(page);
  const draft=await exported(page);
  for (const row of draft.photos) {
    row.note='\u0000'.repeat(4000);
    row.noteUpdatedAt='2026-11-18T00:00:00.000Z';
  }
  await page.locator('#importFile').setInputFiles({name:'large-feedback.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(draft))});
  await expect(page.locator('#importStatus')).toContainText('补入 180 张');
  const calls=[];
  page.on('request',req=>{if(req.url().endsWith('/api/feedback'))calls.push(req.postDataJSON());});
  const rejected=page.waitForResponse(response=>response.url().endsWith('/api/feedback'));
  await page.locator('#submitButton').click();
  expect((await rejected).status()).toBe(400);
  expect(await receipt(request)).toBeNull();
  expect((await exported(page)).photos[0].note).toHaveLength(4000);
  await expect(page.locator('#submitButton')).toHaveText('提交评价');
  await expect(page.locator('#submissionStatus')).toContainText('4 MiB');
  await expect(page.locator('#handoffButton')).toBeDisabled();
  await page.screenshot({path:testInfo.outputPath('rejection-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:testInfo.outputPath('rejection-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:960});
  await ready(page);
  await expect(page.locator('#submitButton')).toHaveText('提交评价');
  await expect(page.locator('#note')).toHaveValue('\u0000'.repeat(4000));
  for (let index=0;index<10;index++) {
    await page.locator('#note').fill('');
    await page.locator('#nextButton').click();
  }
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  expect(calls).toHaveLength(2);
  expect(calls[1].submissionId).not.toBe(calls[0].submissionId);
  const saved=await receipt(request);
  expect(saved.photos.slice(0,10).every(row=>row.note === '')).toBeTruthy();
  expect(saved.photos[10].note).toHaveLength(4000);
});

test('an authorization rejection during retry preserves the already-saved uncertain snapshot',async({page,request})=>{
  await ready(page);
  const calls=[];
  page.on('request',req=>{if(req.url().endsWith('/api/feedback'))calls.push(req.postDataJSON());});
  await page.route('**/api/feedback',async route=>{
    const response=await route.fetch();
    expect(response.ok()).toBeTruthy();
    await route.abort('failed');
  },{times:1});
  await page.locator('#note').fill('TEST: first snapshot saved with lost acknowledgment');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('未确认');
  const first=await receipt(request);
  await page.locator('#note').fill('TEST: newer unsubmitted draft');
  // Restart after the retry refreshes its token but before POST reaches the
  // real service. The old snapshot exists; only this retry is rejected.
  await page.route('**/api/feedback',async route=>{
    const port=server.address().port;
    await stop();
    await start(port);
    const response=await route.fetch();
    expect(response.status()).toBe(403);
    await route.fulfill({response});
  },{times:1});
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('未确认');
  await expect(page.locator('#submitButton')).toHaveText('重试提交');
  await expect(page.locator('#handoffButton')).toBeDisabled();
  expect((await receipt(request)).submissionId).toBe(first.submissionId);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue('TEST: newer unsubmitted draft');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('尚未提交');
  expect(calls).toHaveLength(3);
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[2]).toEqual(calls[0]);
  expect((await receipt(request)).submissionId).toBe(first.submissionId);
});

test('an uncertain submission survives page and server restart without changing retry identity',async({page,request})=>{
  await ready(page);
  let sent;
  await page.route('**/api/feedback',async route=>{
    sent=route.request().postDataJSON();
    await route.fetch();
    await route.abort('failed');
  },{times:1});
  await page.locator('#note').fill('Durable pending draft');
  await page.getByRole('button',{name:'提交评价',exact:true}).click();
  await expect(page.locator('#submissionStatus')).toContainText('未确认');
  const port=server.address().port;
  await stop();
  await start(port);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue('Durable pending draft');
  await page.getByRole('button',{name:'重试提交',exact:true}).click();
  await expect(page.getByRole('status').filter({hasText:'已提交'})).toBeVisible();
  expect((await receipt(request)).submissionId).toBe(sent.submissionId);
});

test('another tab cannot silently overwrite this tab and conflict backup retains complete notes',async({page,context})=>{
  await ready(page);
  const other=await context.newPage();
  await ready(other);
  await page.locator('#note').fill('A'.repeat(4000));
  await expect(other.locator('#conflictBanner')).toBeVisible();
  await other.locator('#note').fill('B'.repeat(4000));
  await expect(page.locator('#note')).toHaveValue('A'.repeat(4000));
  await expect(other.locator('#note')).toHaveValue('B'.repeat(4000));
  expect((await exported(other)).photos[0].note).toBe('B'.repeat(4000));
  await expect(other.locator('#conflictBanner')).toContainText('保留');
  await other.close();
});

test('a confirmed identical shared draft clears its transient tab conflict without acknowledging a handoff',async({page,context,request},testInfo)=>{
  await ready(page);
  await page.locator('#note').fill('Shared draft awaiting explicit submission');
  const before=await exported(page),other=await context.newPage();
  await ready(other);
  await expect(other.locator('#conflictBanner')).toBeHidden();
  await other.evaluate(()=>{
    window.reviewStorageEvents=[];
    window.addEventListener('storage',event=>{
      if(event.key?.startsWith('image-pick:review:')&&event.newValue){
        const state=JSON.parse(event.newValue);
        window.reviewStorageEvents.push({pending:state.pendingSubmission?.submissionId??null,conflict:!document.getElementById('conflictBanner').hidden});
      }
    });
  });
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  // Wait until B has handled both real storage events, not merely A's response.
  await expect.poll(()=>other.evaluate(()=>window.reviewStorageEvents.length)).toBe(2);
  const events=await other.evaluate(()=>window.reviewStorageEvents);
  expect(events[0].pending).toEqual(expect.any(String));
  expect(events[0].conflict).toBe(true);
  expect(events[1].pending).toBeNull();
  const saved=await receipt(request);
  expect(saved.photos[0].note).toBe('Shared draft awaiting explicit submission');
  expect((await exported(other)).photos).toEqual(before.photos);
  await expect(other.locator('#handoffButton')).toBeDisabled();
  await expect(other.locator('#submissionStatus')).toContainText('尚未提交');
  await other.screenshot({path:testInfo.outputPath('identical-draft-after-ack.png')});
  await expect(other.locator('#conflictBanner')).toBeHidden();
  await expect(other.locator('#submitButton')).toBeEnabled();
  expect(await receipt(request)).toEqual(saved);
  await other.setViewportSize({width:390,height:844});
  await other.screenshot({path:testInfo.outputPath('identical-draft-after-ack-narrow.png'),fullPage:true});
  await other.locator('#submitButton').click();
  await expect(other.locator('#submissionStatus')).toContainText('已提交');
  const next=await receipt(request);
  expect(next.submissionId).not.toBe(saved.submissionId);
  expect(next.photos).toEqual(saved.photos);
  await expect(other.locator('#handoffButton')).toBeEnabled();
  await other.close();
});

test('a confirmed shared draft keeps the conflict when this tab edited during submission',async({page,context,request},testInfo)=>{
  await ready(page);
  await page.locator('#note').fill('Snapshot that the server must preserve');
  const other=await context.newPage();
  await ready(other);
  const key=`image-pick:review:v1:${loaded.album.id}:${loaded.album.manifestDigest}`;
  const originalRaw=await other.evaluate(key=>localStorage.getItem(key),key);
  await other.evaluate(()=>{
    window.reviewStorageEvents=[];
    window.addEventListener('storage',event=>{
      if(event.key?.startsWith('image-pick:review:')&&event.newValue)window.reviewStorageEvents.push(event.newValue);
    });
  });
  let release,stored;
  const held=new Promise(resolve=>{release=resolve;}),storedPromise=new Promise(resolve=>{stored=resolve;});
  // The real server validates and stores the receipt; only its acknowledgment waits.
  await page.route('**/api/feedback',async route=>{
    const response=await route.fetch();
    expect(response.ok()).toBeTruthy();stored();await held;await route.fulfill({response});
  },{times:1});
  try {
    await page.locator('#submitButton').click();
    await storedPromise;
    const saved=await receipt(request);
    await expect(other.locator('#conflictBanner')).toBeVisible();
    await other.locator('#note').fill('This tab has a newer unsaved opinion');
    const unsaved=await exported(other);
    release();
    await expect(page.locator('#submissionStatus')).toContainText('已提交');
    await expect.poll(()=>other.evaluate(()=>window.reviewStorageEvents.length)).toBe(2);
    expect(await other.evaluate(key=>localStorage.getItem(key),key)).toBe(originalRaw);
    await expect(other.locator('#conflictBanner')).toBeVisible();
    await expect(other.locator('#submitButton')).toBeDisabled();
    await expect(other.locator('#handoffButton')).toBeDisabled();
    await expect(other.locator('#note')).toHaveValue('This tab has a newer unsaved opinion');
    const after=await exported(other);
    expect(after.photos).toEqual(unsaved.photos);
    expect(after.draft).toBe(true);expect(after.submittedAt).toBeNull();
    expect(await receipt(request)).toEqual(saved);
    expect(saved.photos[0].note).toBe('Snapshot that the server must preserve');
    await other.locator('#conflictBanner').scrollIntoViewIfNeeded();
    await other.screenshot({path:testInfo.outputPath('changed-draft-conflict-preserved.png')});
  } finally {release();await other.close();}
});

test('adopting another tab draft resets the image view only when the filtered photo changes',async({page,context,request},testInfo)=>{
  await ready(page);
  await page.locator('#note').fill('Submitted feedback remains an independent snapshot');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const saved=await receipt(request);
  const other=await context.newPage();
  await ready(other);
  await other.locator('#statusFilter').selectOption('unreviewed');
  await other.locator('#zoomIn').click();
  await other.locator('#zoomIn').click();
  await other.locator('#zoomIn').click();
  const zoomed=await other.locator('#zoomValue').textContent();
  expect(zoomed).not.toBe('1×');

  // Adopting changed feedback for the same photo must not interrupt inspection.
  await page.locator('#note').fill('New draft feedback stays separate from the saved receipt');
  await other.locator('#conflictBanner').waitFor({state:'visible'});
  const samePhotoDraft=await exported(page);
  await other.locator('#useExternal').click();
  await expect(other.locator('#conflictBanner')).toBeHidden();
  await expect(other.locator('#photoCode')).toHaveText('circle');
  await expect(other.locator('#zoomValue')).toHaveText(zoomed);
  await expect(other.locator('#note')).toHaveValue('New draft feedback stays separate from the saved receipt');
  expect((await exported(other)).photos).toEqual(samePhotoDraft.photos);
  expect(await receipt(request)).toEqual(saved);

  // Marking that photo elsewhere removes it from this tab's unreviewed filter.
  await page.locator('[data-verdict="selected"]').click();
  await other.locator('#conflictBanner').waitFor({state:'visible'});
  const changedPhotoDraft=await exported(page);
  await other.locator('#useExternal').click();
  await expect(other.locator('#conflictBanner')).toBeHidden();
  await expect(other.locator('#photoCode')).toHaveText('arch');
  await expect.poll(()=>other.locator('#currentImage').evaluate(img=>img.complete&&img.naturalWidth>0)).toBe(true);
  await expect(other.locator('#note')).toHaveValue('');
  const adopted=await exported(other);
  expect(adopted.photos).toEqual(changedPhotoDraft.photos);
  expect(adopted.photos[0].note).toBe('New draft feedback stays separate from the saved receipt');
  expect(adopted.photos[0].localVerdict).toBe('selected');
  expect(adopted.draft).toBe(true);
  expect(adopted.submittedAt).toBeNull();
  expect(await receipt(request)).toEqual(saved);
  await expect(other.locator('#submissionStatus')).toContainText('尚未提交');
  await other.screenshot({path:testInfo.outputPath('external-draft-filtered-photo.png')});
  await expect(other.locator('#zoomValue')).toHaveText('1×');
  const bounds=await other.locator('#currentImage').evaluate(img=>{
    const image=img.getBoundingClientRect(),viewport=img.parentElement.getBoundingClientRect();
    return {left:image.left,top:image.top,right:image.right,bottom:image.bottom,viewport:{left:viewport.left,top:viewport.top,right:viewport.right,bottom:viewport.bottom}};
  });
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.viewport.left-1);
  expect(bounds.top).toBeGreaterThanOrEqual(bounds.viewport.top-1);
  expect(bounds.right).toBeLessThanOrEqual(bounds.viewport.right+1);
  expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewport.bottom+1);
  await other.close();
});

test('same-origin album changes and changed revisions do not inherit old draft opinions',async({page})=>{
  await ready(page);
  await page.locator('#note').fill('Only for this image version');
  const port=server.address().port;
  const original=structuredClone(manifest);
  await stop();
  manifest.id='different-album';
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start(port);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue('');
  await stop();
  manifest={...original,revision:'second-version'};
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start(port);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue('');
  await stop();
  await writeFile(manifestPath,JSON.stringify(original));
  await start(port);
  await ready(page);
  await expect(page.locator('#note')).toHaveValue('Only for this image version');
});

test('storage failures remain visible and offline draft export keeps the unsaved edit',async({page})=>{
  await ready(page);
  // Failure at the browser storage boundary; the viewer/model and export stay real.
  await page.evaluate(()=>{Storage.prototype.setItem=function(){throw new DOMException('Full','QuotaExceededError');};});
  await page.locator('#note').fill('Retain despite full storage');
  await expect(page.locator('#saveStatus')).toContainText('未能保存');
  expect((await exported(page)).photos[0].note).toBe('Retain despite full storage');
});

test('a disconnected bootstrap leaves review filters disabled until successful retry',async({page})=>{
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/album',route=>route.abort('failed'),{times:1});
  await page.goto(base);
  await expect(page.locator('#fatalError')).toBeVisible();
  await expect(page.locator('#statusFilter')).toBeDisabled();
  await expect(page.locator('#submitButton')).toBeDisabled();
  await page.getByRole('button',{name:'重新连接',exact:true}).click();
  await expect(page.locator('#currentImage')).toBeVisible();
  await expect(page.locator('#statusFilter')).toBeEnabled();
  expect(errors).toEqual([]);
});

test('filters, complete-note limits and immediate reverse pan remain usable',async({page})=>{
  await ready(page);
  await page.locator('#note').fill('Original note');
  await page.locator('#note').fill('x'.repeat(4001));
  await expect(page.locator('#note')).toHaveValue('Original note');
  await expect(page.locator('#toast')).toContainText('4000');
  await page.locator('#statusFilter').selectOption('reject');
  await expect(page.locator('#emptyState')).toBeVisible();
  await page.locator('#clearFilters').click();
  await expect(page.locator('.thumb')).toHaveCount(loaded.album.photos.length);
  await page.locator('#zoomIn').click();
  await page.locator('#zoomIn').click();
  await page.locator('#zoomIn').click();
  const viewport=await page.locator('#currentViewport').boundingBox();
  const x=viewport.x+viewport.width*.5,y=viewport.y+viewport.height*.4;
  await page.mouse.move(x,y);await page.mouse.down();
  await page.mouse.move(x,y+1200,{steps:5});
  const before=await page.locator('#currentImage').boundingBox();
  await page.mouse.move(x,y+1150,{steps:2});
  const after=await page.locator('#currentImage').boundingBox();
  await page.mouse.up();
  expect(after.y).toBeLessThan(before.y-10);
  await page.locator('#fitButton').click();
  await page.locator('#focusButton').click();
  await expect(page.locator('.review-panel')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('.review-panel')).toBeVisible();
});

test('actual canvas-generated JPEG and WebP decode through the real image service',async({page,request})=>{
  const shapes=[
    {id:'jpeg-shape',file:'shape.jpg',mimeType:'image/jpeg',width:144,height:96},
    {id:'webp-shape',file:'shape.webp',mimeType:'image/webp',width:80,height:128},
  ];
  const encoded=await page.evaluate(items=>items.map(item=>{
    const canvas=document.createElement('canvas');
    canvas.width=item.width;canvas.height=item.height;
    const context=canvas.getContext('2d');
    context.fillStyle='#f4eee1';context.fillRect(0,0,item.width,item.height);
    context.fillStyle='#4a7980';context.fillRect(item.width*.2,item.height*.25,item.width*.6,item.height*.5);
    context.fillStyle='#d48058';context.beginPath();context.arc(item.width*.5,item.height*.5,Math.min(item.width,item.height)*.2,0,Math.PI*2);context.fill();
    return canvas.toDataURL(item.mimeType,.85);
  }),shapes);
  await stop();
  for(let index=0;index<shapes.length;index++) {
    expect(encoded[index].startsWith(`data:${shapes[index].mimeType};base64,`)).toBeTruthy();
    await writeFile(join(directory,shapes[index].file),Buffer.from(encoded[index].split(',')[1],'base64'));
  }
  manifest.photos=shapes.map(shape=>({id:shape.id,file:shape.file,title:shape.id,group:'Synthetic encodings'}));
  await writeFile(manifestPath,JSON.stringify(manifest));
  await start();
  const bootstrap=await request.get(`${base}/api/album`);
  expect(bootstrap.ok()).toBeTruthy();
  const publicAlbum=(await bootstrap.json()).album;
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await ready(page);
  for(const shape of shapes) {
    const photo=publicAlbum.photos.find(item=>item.id === shape.id);
    expect({mimeType:photo.mimeType,width:photo.width,height:photo.height}).toEqual({mimeType:shape.mimeType,width:shape.width,height:shape.height});
    const imageResponse=await request.get(`${base}${photo.url}`);
    expect(imageResponse.ok()).toBeTruthy();
    expect(imageResponse.headers()['content-type']).toBe(shape.mimeType);
    await select(page,shape.id);
    await expect.poll(()=>page.locator('#currentImage').evaluate(image=>({complete:image.complete,width:image.naturalWidth,height:image.naturalHeight}))).toEqual({complete:true,width:shape.width,height:shape.height});
    await expect(page.locator('#currentViewport .image-message')).toBeHidden();
  }
  expect(errors).toEqual([]);
});
