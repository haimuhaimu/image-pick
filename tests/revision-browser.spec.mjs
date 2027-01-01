import {test,expect} from '@playwright/test';
import {writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture,submission,png} from './fixtures.mjs';
import {loadAlbum} from '../src/manifest.mjs';
import {loadReviewContext} from '../src/review-context.mjs';
import {readHandoff} from '../src/handoff.mjs';
import {saveReceipt,readFeedback,readReceiptById} from '../src/review-store.mjs';
import {createAlbumServer} from '../src/server.mjs';
import {draftKey,makeLocalState} from '../web/model.mjs';
import {generateRereviewDemo} from '../scripts/demo.mjs';

let f,server,base,cleanup,loaded,context;
test.beforeEach(async()=>{
  f=await fixture({after:fn=>cleanup=fn},3);
  const old=await loadAlbum(f.manifest),r1=submission(old.album,'old-r1');
  r1.photos[0].localVerdict='rework';r1.photos[0].note='只去纹理，保留颜色。\n<img src=x onerror=alert(1)>';
  await saveReceipt(old.album,r1,f.reviews);
  const r2=submission(old.album,'old-r2');r2.photos[0].note='This later receipt is not the requested feedback';await saveReceipt(old.album,r2,f.reviews);
  const next={...f.source,revision:'2',photos:[...f.source.photos,{id:'new-photo',file:'new.png',title:'This round',comparisons:{previous:'photo-1'}}]};
  await writeFile(join(f.dir,'new.png'),png(20,30,180));
  const manifestPath=join(f.dir,'next.json');await writeFile(manifestPath,JSON.stringify(next));loaded=await loadAlbum(manifestPath);
  const sidecar={schemaVersion:1,albumId:loaded.album.id,manifestDigest:loaded.album.manifestDigest,currentPhotoIds:['new-photo'],history:[{photoId:'photo-1',manifest:'album.json',manifestDigest:old.album.manifestDigest,submissionId:'old-r1'}],results:[{photoId:'new-photo',previousPhotoId:'photo-1',previousSubmissionId:'old-r1',summary:'清理纹理；保留颜色。'}]};
  const contextPath=join(f.dir,'context.json');await writeFile(contextPath,JSON.stringify(sidecar));
  context=await loadReviewContext({contextPath,manifestPath,album:loaded.album,reviewsDirectory:f.reviews});
  server=createAlbumServer({...loaded,reviewsDirectory:f.reviews,reviewContext:context});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});base=`http://127.0.0.1:${server.address().port}`;
});
test.afterEach(async()=>{if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await cleanup();});

for(const narrow of [false,true])test(`generated rereview demo preserves real new feedback and read-only example history (${narrow?'narrow touch':'desktop'})`,async({browser},testInfo)=>{
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  const demo=await generateRereviewDemo(join(f.dir,'public-demo'));
  loaded=await loadAlbum(demo.manifestPath);context=await loadReviewContext({...demo,album:loaded.album});
  const old=await loadAlbum(join(f.dir,'public-demo','album-v1.json'));
  const before=await readFeedback(old.album,demo.reviewsDirectory);
  server=createAlbumServer({...loaded,reviewsDirectory:demo.reviewsDirectory,reviewContext:context});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const browserContext=await browser.newContext(narrow?{viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'dark',reducedMotion:'reduce'}:{viewport:{width:1440,height:960}});
  const page=await browserContext.newPage(),activate=async locator=>narrow?locator.tap():locator.click();
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await expect(page.locator('#filmstrip .thumb')).toHaveCount(2);
    await expect(page.locator('#note')).toHaveValue('');
    await activate(page.locator('#filmstrip [data-photo-id="triangle-new"]'));
    await expect(page.locator('#revisionCard')).toContainText('合成示例意见');
    await page.locator('#comparisonRole').selectOption('reference');
    await page.locator('#note').fill('我的本轮评价：三角还没有变成暖金色');
    await activate(page.locator('[data-verdict="rework"]'));
    await activate(page.locator('#viewPrevious'));
    await expect(page.locator('#note')).toBeHidden();
    await expect(page.locator('#historyNote')).toContainText('合成示例意见');
    await activate(page.locator('#returnCurrent'));
    await expect(page.locator('#photoCode')).toHaveText('triangle-new');
    await expect(page.locator('#note')).toHaveValue('我的本轮评价：三角还没有变成暖金色');
    await expect(page.locator('#comparisonRole')).toHaveValue('reference');
    await activate(page.locator('#submitButton'));await expect(page.locator('#submissionStatus')).toContainText('已提交');
    const {receipt}=await readFeedback(loaded.album,demo.reviewsDirectory);
    expect(receipt.photos.find(row=>row.id==='triangle-new').localVerdict).toBe('rework');
    expect(receipt.photos.find(row=>row.id==='circle-new').localVerdict).toBeNull();
    expect(receipt.photos.find(row=>row.id==='triangle-old').note).toBe('');
    expect(await readFeedback(old.album,demo.reviewsDirectory)).toEqual(before);
    await generateRereviewDemo(join(f.dir,'public-demo'));
    await page.reload();await activate(page.locator('#filmstrip [data-photo-id="triangle-new"]'));
    await expect(page.locator('#note')).toHaveValue('我的本轮评价：三角还没有变成暖金色');
    await page.locator('#comparisonRole').selectOption('reference');
    for(const id of ['currentImage','referenceImage'])await expect.poll(()=>page.locator(`#${id}`).evaluate(img=>img.complete&&img.naturalWidth>0)).toBe(true);
    await page.locator('#currentViewport').scrollIntoViewIfNeeded();
    await page.screenshot({path:testInfo.outputPath('rereview-images.png')});
    if(narrow)await page.locator('#revisionCard').scrollIntoViewIfNeeded();
    await page.screenshot({path:testInfo.outputPath('rereview-demo.png')});
  }finally{await browserContext.close();}
});

async function addSecondCurrentPhoto({currentFirst=false,annotations,currentSize=[24,32]}={}) {
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  const old=await loadAlbum(f.manifest),previous=submission(old.album,'second-photo-feedback');
  previous.photos[1].localVerdict='rework';previous.photos[1].note='第二张：保留构图，只去背景纹理。';
  if(annotations)Object.assign(previous.photos[1],{annotations,annotationsUpdatedAt:'2026-07-15T00:00:00.000Z'});
  await saveReceipt(old.album,previous,f.reviews);
  const manifestPath=join(f.dir,'next.json'),next=JSON.parse(await readFile(manifestPath,'utf8'));
  next.photos.push({id:'second-new-photo',file:'second-new.png',title:'Second current image',comparisons:{previous:'photo-2',reference:'photo-3'}});
  if(currentFirst)next.photos.unshift(next.photos.splice(next.photos.findIndex(photo=>photo.id==='new-photo'),1)[0]);
  await writeFile(join(f.dir,'second-new.png'),png(...currentSize,160));
  await writeFile(manifestPath,JSON.stringify(next));loaded=await loadAlbum(manifestPath);
  const contextPath=join(f.dir,'context.json'),sidecar=JSON.parse(await readFile(contextPath,'utf8'));
  sidecar.manifestDigest=loaded.album.manifestDigest;sidecar.currentPhotoIds.push('second-new-photo');
  sidecar.history.push({photoId:'photo-2',manifest:'album.json',manifestDigest:old.album.manifestDigest,submissionId:'second-photo-feedback'});
  sidecar.results.push({photoId:'second-new-photo',previousPhotoId:'photo-2',previousSubmissionId:'second-photo-feedback',summary:'第二张：已去背景纹理。'});
  await writeFile(contextPath,JSON.stringify(sidecar));
  context=await loadReviewContext({contextPath,manifestPath,album:loaded.album,reviewsDirectory:f.reviews});
  server=createAlbumServer({...loaded,reviewsDirectory:f.reviews,reviewContext:context});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});base=`http://127.0.0.1:${server.address().port}`;
}

test('inspect each earlier repair in read-only history without replacing the current inspection',async({page})=>{
  await addSecondCurrentPhoto({annotations:[{box:[.2,.2,.4,.4],note:'first round'}]});
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  const second=loaded.album,request=submission(second,'round-two');
  Object.assign(request.photos.find(p=>p.id==='second-new-photo'),{
    localVerdict:'rework',annotations:[{box:[.34,.34,.75,.75],note:'second round'}],annotationsUpdatedAt:null,
  });
  const saved=await saveReceipt(second,request,f.reviews);
  const third=JSON.parse(await readFile(join(f.dir,'next.json'),'utf8'));
  third.revision='3';
  third.photos.push({id:'third',file:'third.png',title:'Latest',comparisons:{previous:'second-new-photo'}});
  await writeFile(join(f.dir,'third.png'),png(24,32,100));
  const manifestPath=join(f.dir,'third.json'),contextPath=join(f.dir,'context.json');
  await writeFile(manifestPath,JSON.stringify(third));
  loaded=await loadAlbum(manifestPath);
  const sidecar=JSON.parse(await readFile(contextPath,'utf8'));
  sidecar.manifestDigest=loaded.album.manifestDigest;
  sidecar.currentPhotoIds=['third'];
  sidecar.history.push({photoId:'second-new-photo',manifest:'next.json',manifestDigest:second.manifestDigest,submissionId:'round-two'});
  sidecar.results=sidecar.results.filter(r=>r.photoId==='second-new-photo');
  sidecar.results.push({photoId:'third',previousPhotoId:'second-new-photo',previousSubmissionId:'round-two',summary:'Third version'});
  await writeFile(contextPath,JSON.stringify(sidecar));
  context=await loadReviewContext({contextPath,manifestPath,album:loaded.album,reviewsDirectory:f.reviews});
  server=createAlbumServer({...loaded,reviewsDirectory:f.reviews,reviewContext:context});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await page.goto('http://127.0.0.1:'+server.address().port);
  const inspect=page.getByRole('button',{name:'对照上版标注 1'});
  await page.locator('#note').fill('my draft');
  await inspect.click();
  await expect(page.locator('#regionNote')).toHaveText('second round');
  const prompt=page.locator('#revisionCard').getByText(/请重新评价/);
  await expect(prompt).toBeVisible();
  await page.locator('#viewPrevious').click();
  await expect(page.locator('#annotateButton')).toBeDisabled();
  await expect(prompt).toBeHidden();
  await expect(inspect).toBeVisible();
  await inspect.click();
  await expect(page.locator('#regionNote')).toHaveText('first round');
  await expect(page.getByRole('button',{name:'这处还要改'})).toHaveCount(0);
  await expect(page.locator('#referenceImage')).toHaveAttribute('data-photo-id','photo-2');
  await expect(page.locator('#previousRegion .annotation-ring')).toBeInViewport();
  await expect(page.locator('#annotationList')).toContainText('second round');
  const pin=page.getByRole('button',{name:'查看标注 1'});
  const ring=page.locator('#currentViewport .annotation-ring');
  await expect(pin).toBeInViewport();
  await expect(ring).not.toBeInViewport({ratio:.95});
  await pin.click();
  await expect(ring).toBeInViewport({ratio:.95});
  await inspect.click();
  await page.locator('#returnCurrent').click();
  await expect(page.locator('#regionNote')).toHaveText('second round');
  await expect(prompt).toBeVisible();
  await expect(page.locator('#note')).toHaveValue('my draft');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const {receipt}=await readFeedback(loaded.album,f.reviews);
  for(const row of receipt.photos)expect(row.annotations??[]).toEqual([]);
  expect(await readReceiptById(second,f.reviews,'round-two')).toEqual(saved);
});

test('redraw and note editing bring a clipped current mark back from a distant prior inspection',async({page})=>{
  await addSecondCurrentPhoto({annotations:[
    {box:[.1,.1,.25,.25],note:'upper left'}, {box:[.7,.7,.85,.85],note:'lower right'},
  ]});
  await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  const inspect=i=>page.getByRole('button',{name:'对照上版标注 '+i});
  await inspect(2).click();
  await page.locator('#annotateButton').click();
  await page.locator('#currentViewport').click();
  const ring=page.locator('#currentViewport .annotation-ring'),input=page.locator('#annotationList textarea');
  await input.fill('keep my note');
  for(const control of [page.getByRole('button',{name:'重画标注 1'}),input]) {
    await inspect(1).click();
    await expect(ring).not.toBeInViewport();
    await control.click();
    await expect(ring).toBeInViewport({ratio:.95});
    await expect(inspect(1)).toHaveAttribute('aria-pressed','false');
    await expect(input).toHaveValue('keep my note');
  }
  await expect(input).toBeFocused();
  await expect(page.locator('#annotateButton')).toHaveAttribute('aria-pressed','false');
  // Tabbing onto the distant pin must not scroll just one of the two panes.
  await inspect(1).click();
  await page.keyboard.press('Shift+Tab');
  const pin=page.getByRole('button',{name:'查看标注 1'});
  await expect(pin).toBeFocused();
  await expect(pin).toBeInViewport();
  // The photos have different aspect ratios; compare the point at the center.
  const relativeCenter=async id=>{
    const img=await page.locator('#'+id+'Image').boundingBox();
    const view=await page.locator('#'+id+'Viewport').boundingBox();
    return [(view.x+view.width/2-img.x)/img.width,(view.y+view.height/2-img.y)/img.height];
  };
  const [x,y]=await relativeCenter('reference'),[currentX,currentY]=await relativeCenter('current');
  expect(currentX).toBeCloseTo(x,2);
  expect(currentY).toBeCloseTo(y,2);
});

test('redrawing across different aspect ratios keeps the marked area visible in both panes',async({page})=>{
  await addSecondCurrentPhoto({currentSize:[12,120],annotations:[{box:[.3,.1,.5,.15],note:'top'}]});
  await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await page.locator('#fitButton').click();
  await page.locator('#annotateButton').click();
  const img=await page.locator('#currentImage').boundingBox();
  await page.mouse.move(img.x+img.width*.1,img.y+img.height*.8);
  await page.mouse.down();
  await page.mouse.move(img.x+img.width*.9,img.y+img.height*.85);
  await page.mouse.up();
  const ring=page.locator('#currentViewport .annotation-ring');
  await expect(ring).toBeInViewport();
  await page.getByRole('button',{name:'对照上版标注 1'}).click();
  await expect(ring).not.toBeInViewport();
  await page.getByRole('button',{name:'重画标注 1'}).click();
  await expect(ring).toBeInViewport({ratio:.95});
  const ref=await page.locator('#referenceImage').boundingBox();
  const pane=await page.locator('#referenceViewport').boundingBox();
  expect(ref.x+ref.width*.1).toBeGreaterThanOrEqual(pane.x-1);
  expect(ref.x+ref.width*.9).toBeLessThanOrEqual(pane.x+pane.width+1);
  expect(ref.y+ref.height*.8).toBeGreaterThanOrEqual(pane.y-1);
  expect(ref.y+ref.height*.85).toBeLessThanOrEqual(pane.y+pane.height+1);
});

test('carry just one unresolved region into a new, independently editable handoff',async({page})=>{
  const fixed={box:[.1,.1,.3,.3],note:'fixed detail'};
  const pending={box:[.6,.6,.8,.8],note:'reduce glare'};
  await addSecondCurrentPhoto({annotations:[fixed,pending]});
  const old=(await loadAlbum(f.manifest)).album;
  const original=await readReceiptById(old,f.reviews,'second-photo-feedback');
  await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  const inspect=i=>page.getByRole('button',{name:'对照上版标注 '+i});
  await inspect(1).click();
  await inspect(2).click();
  const add=page.getByRole('button',{name:'这处还要改'});
  await expect(add).toBeVisible();
  await add.click();
  const notes=page.locator('#annotationList textarea');
  await expect(notes).toHaveCount(1);
  await expect(notes).toHaveValue(pending.note);
  await expect(page.locator('[data-verdict="rework"]')).toHaveAttribute('aria-pressed','false');
  await notes.fill('only soften the right edge');
  await page.reload();
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await inspect(2).click();
  await expect(page.locator('#regionNote')).toHaveText(pending.note);
  await page.getByRole('button',{name:'查看本轮标注 1'}).click();
  await expect(notes).toHaveCount(1);
  await expect(notes).toHaveValue('only soften the right edge');
  await page.locator('#markRework').click();
  await page.locator('#submitButton').click();
  await page.locator('#handoffButton').click();
  await expect(page.locator('#handoffDialog')).toContainText('only soften the right edge');
  await expect(page.locator('#handoffDialog')).not.toContainText(fixed.note);
  await expect(page.locator('#handoffText')).not.toHaveValue(/only soften/);
  const {album}=await loadAlbum(join(f.dir,'next.json'));
  const {receipt}=await readFeedback(album,f.reviews);
  const handoff=await readHandoff(album,f.reviews,receipt.submissionId,album.manifestDigest);
  expect(handoff.targets.map(t=>t.id)).toEqual(['second-new-photo']);
  expect(handoff.targets[0].feedback).toEqual({localVerdict:'rework',note:'',
    annotations:[{box:pending.box,note:'only soften the right edge'}]});
  expect(await readReceiptById(old,f.reviews,'second-photo-feedback')).toEqual(original);
});

test('a redrawn region still belongs to its source after reload, even when two old boxes coincide',async({page})=>{
  const box=[.35,.35,.65,.65];
  await addSecondCurrentPhoto({annotations:[{box,note:'edge'},{box,note:'texture'}]});
  await page.goto(base);
  const open=()=>page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await open();
  const inspect=i=>page.getByRole('button',{name:'对照上版标注 '+i}).click();
  const add=page.getByRole('button',{name:'这处还要改'});
  await inspect(1);
  await add.click();
  await inspect(2);
  await expect(add).toBeVisible();
  await add.click();
  await page.getByRole('button',{name:'删除标注 1'}).click();
  const note=page.locator('#annotationList textarea');
  await expect(note).toHaveValue('texture');
  await note.fill('narrower area');
  await page.getByRole('button',{name:'重画标注 1'}).click();
  await page.locator('#currentViewport').click();
  await page.reload();
  await open();
  await inspect(2);
  await expect(add).toHaveCount(0);
  await page.getByRole('button',{name:'查看本轮标注 1'}).click();
  await expect(note).toHaveValue('narrower area');
  await page.locator('#markRework').click();
  await page.locator('#submitButton').click();
  await expect(page.locator('#handoffButton')).toBeEnabled();
  const {receipt}=await readFeedback(loaded.album,f.reviews);
  const result=await readHandoff(loaded.album,f.reviews,receipt.submissionId,loaded.album.manifestDigest);
  const marks=result.targets[0].feedback.annotations;
  expect(marks).toHaveLength(1);
  expect(marks[0].box).not.toEqual(box);
  expect(marks[0].note).toBe('narrower area');
});

test('touch review keeps the copied note and rework action readable together',async({browser})=>{
  await addSecondCurrentPhoto({annotations:[{box:[.3,.3,.5,.5],note:'adjust the edge'}]});
  const ctx=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  try {
    const page=await ctx.newPage();
    await page.goto(base);
    await page.locator('#filmstrip [data-photo-id="second-new-photo"]').tap();
    await page.getByRole('button',{name:'对照上版标注 1'}).tap();
    await page.getByRole('button',{name:'这处还要改'}).tap();
    const note=page.locator('#annotationList textarea');
    await expect(note).not.toBeFocused({timeout:500});
    await expect(note).toBeInViewport({ratio:.95});
    await expect(page.locator('#markRework')).toBeInViewport({ratio:.95});
    await expect(page.locator('#currentViewport .annotation-ring')).toBeInViewport();
    await expect(page.locator('#toast')).toBeHidden({timeout:500});
  }finally{await ctx.close();}
});

test('touch carry-over respects existing work, the six-mark limit and removal',async({browser})=>{
  const mark={box:[.6,.6,.8,.8],note:''};
  await addSecondCurrentPhoto({annotations:[mark]});
  const ctx=await browser.newContext({viewport:{width:375,height:760},isMobile:true,hasTouch:true});
  try {
    const page=await ctx.newPage();
    await page.goto(base);
    await page.locator('#filmstrip [data-photo-id="second-new-photo"]').tap();
    await page.locator('[data-verdict="selected"]').tap();
    await page.locator('#note').fill('current feedback');
    for(let i=0;i<6;i++) {
      await page.locator('#annotateButton').tap();
      await page.locator('#currentViewport').tap();
    }
    const notes=page.locator('#annotationList textarea');
    await notes.first().fill('keep');
    await page.getByRole('button',{name:'对照上版标注 1'}).tap();
    const add=page.getByRole('button',{name:'这处还要改'});
    await expect(add).toBeVisible();
    await add.tap();
    await expect(page.locator('#toast')).toContainText('6');
    await expect(notes).toHaveCount(6);
    await page.getByRole('button',{name:'删除标注 6'}).tap();
    await add.tap();
    await expect(notes).toHaveCount(6);
    await expect(notes.last()).toHaveValue('');
    await expect(notes.first()).toHaveValue('keep');
    await expect(page.locator('[data-verdict="selected"]')).toHaveAttribute('aria-pressed','true');
    await expect(page.locator('#note')).toHaveValue('current feedback');
    await page.getByRole('button',{name:'删除标注 6'}).tap();
    await expect(add).toBeEnabled();
    await expect(notes).toHaveCount(5);
  }finally{await ctx.close();}
});

test('narrow re-review locates the old mark on both versions without copying it into this draft',async({browser})=>{
  await addSecondCurrentPhoto({annotations:[
    {box:[.12,.2,.28,.3],note:'左上留白'}, {box:[.65,.75,.85,.85],note:'右下阴影'},
  ]});
  const ctx=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  try {
    const page=await ctx.newPage();
    await page.goto(base);
    await page.locator('#filmstrip [data-photo-id="second-new-photo"]').tap();
    await page.locator('#note').fill('本轮独立意见');
    await page.locator('#comparisonRole').selectOption('reference');
    const viewer=page.locator('.viewer');
    const choose=i=>viewer.getByRole('button',{name:'对照上版标注 '+i,exact:true});
    await expect(choose(1)).toBeVisible();
    for(const [index,x,y,note] of [[1,.2,.25,'左上留白'],[2,.75,.8,'右下阴影']]) {
      await choose(index).tap();
      await expect(choose(index)).toHaveAttribute('aria-pressed','true');
      await expect(viewer.getByText(note,{exact:true})).toBeInViewport();
      await expect(page.locator('#referenceImage')).toHaveAttribute('data-photo-id','photo-2');
      await expect(page.locator('#referenceViewport .annotation-ring')).toBeInViewport();
      await expect(page.locator('#currentViewport .annotation-ring')).toHaveCount(0);
      for(const id of ['current','reference']) {
        const view=await page.locator('#'+id+'Viewport').boundingBox();
        const img=await page.locator('#'+id+'Image').boundingBox();
        expect(img.width).toBeGreaterThan(view.width*2);
        const px=img.x+img.width*x,py=img.y+img.height*y;
        expect(Math.abs(px-view.x-view.width/2)).toBeLessThan(view.width*.2);
        expect(Math.abs(py-view.y-view.height/2)).toBeLessThan(view.height*.25);
        expect(py).toBeGreaterThan(0);
        expect(py).toBeLessThan(844);
      }
    }
    await page.locator('#fitButton').tap();
    await expect(page.locator('#referenceViewport .annotation-ring')).not.toBeVisible();
    await expect(page.locator('#zoomValue')).toHaveText('1×');
    await choose(2).tap();
    await page.locator('#viewPrevious').tap();
    await expect(page.locator('#currentImage')).toBeInViewport();
    await expect(page.locator('#currentViewport')).toBeInViewport({ratio:.95});
    await expect(page.locator('#currentViewport .annotation-ring')).toHaveCount(2);
    await page.locator('#returnCurrent').tap();
    await expect(choose(2)).toHaveAttribute('aria-pressed','true');
    await expect(page.locator('#referenceViewport .annotation-ring')).toBeInViewport();
    await expect(page.locator('#currentImage')).toBeInViewport();
    await page.locator('#comparisonRole').selectOption('reference');
    await expect(page.locator('#referenceViewport .annotation-ring')).not.toBeVisible();
    await expect(page.locator('#note')).toHaveValue('本轮独立意见');
    await page.locator('#submitButton').tap();
    await expect(page.locator('#submissionStatus')).toContainText('已提交');
    const {receipt}=await readFeedback(loaded.album,f.reviews);
    for(const row of receipt.photos)expect(row.annotations??[]).toEqual([]);
    await page.locator('#filmstrip [data-photo-id="new-photo"]').tap();
    await expect(choose(1)).toHaveCount(0);
  }finally{await ctx.close();}
});

test('focus mode hides inspection controls with the overlay and restores the chosen mark on exit',async({page})=>{
  await addSecondCurrentPhoto({annotations:[{box:[.2,.3,.4,.5],note:'left'}]});
  await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  const button=page.getByRole('button',{name:'对照上版标注 1'});
  const ring=page.locator('#referenceViewport .annotation-ring');
  await button.click();
  await expect(ring).toBeInViewport();
  await page.locator('#focusButton').click();
  await expect(ring).toBeHidden();
  await expect(page.locator('#regionReview')).toBeHidden();
  await page.locator('#focusButton').click();
  await expect(button).toHaveAttribute('aria-pressed','true');
  await expect(ring).toBeInViewport();
});

test('returning to a mark shows the previous image even if it finished loading in history',async({page})=>{
  await addSecondCurrentPhoto({annotations:[{box:[.2,.3,.4,.5],note:'left'}]});
  await page.goto(base);
  await page.locator('#singleButton').click();
  const gate=Promise.withResolvers();
  const previous=page.locator('#referenceImage');
  await page.route(url=>url.pathname==='/images/photo-2',async route=>{
    await gate.promise;
    await route.continue();
  });
  try {
    await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
    await page.getByRole('button',{name:'对照上版标注 1'}).click();
    await expect(page.locator('#referenceViewport .image-message')).toBeVisible();
    await page.locator('#viewPrevious').click();
    await expect(page.locator('#referencePane')).toBeHidden();
  } finally { gate.resolve(); }
  await previous.evaluate(img=>img.decode());
  await page.locator('#returnCurrent').click();
  await expect(previous).toHaveAttribute('data-photo-id','photo-2');
  await expect(previous).toBeVisible();
  await expect(page.locator('#referenceViewport .annotation-ring')).toBeInViewport();
});

test('上一版的圈选只读，切回和提交本轮均不继承或改写历史圈选',async({page})=>{
  const note='只修左上角的亮斑。';
  await addSecondCurrentPhoto({annotations:[{box:[.2,.25,.5,.6],note}]});
  const old=await loadAlbum(f.manifest);
  const readPrevious=()=>readReceiptById(old.album,f.reviews,'second-photo-feedback');
  const before=await readPrevious();
  await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  const rings=page.locator('#currentViewport .annotation-ring'),list=page.locator('#annotationList');
  const button=page.locator('#annotateButton');
  const checkCurrent=async()=>{
    await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
    await expect(button).toBeEnabled();
    await expect(rings).toHaveCount(0);
    await expect(list).not.toContainText(note);
    await expect(list.locator('textarea')).toHaveCount(0);
  };
  await checkCurrent();
  await page.locator('#note').fill('本轮保留现状');
  await page.locator('#viewPrevious').click();
  await expect(page.locator('#photoCode')).toHaveText('photo-2');
  await expect(rings).toHaveCount(1);
  await expect(rings).toBeVisible();
  await expect(list).toBeVisible();
  await expect(list).toContainText(note);
  await expect(list.locator('textarea:read-write, input:read-write, [contenteditable="true"]')).toHaveCount(0);
  await expect(button).toBeDisabled();
  await page.locator('#returnCurrent').click();
  await checkCurrent();
  await expect(page.locator('#note')).toHaveValue('本轮保留现状');
  await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const {receipt}=await readFeedback(loaded.album,f.reviews);
  for(const row of receipt.photos)expect(row.annotations??[]).toEqual([]);
  expect(await readPrevious()).toEqual(before);
});

test('return from previous feedback resumes the exact current image and comparison, without misattributing notes',async({page})=>{
  await addSecondCurrentPhoto();await page.goto(base);
  await page.locator('#note').fill('第一张的意见，请保留');
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await page.locator('#note').fill('第二张复评草稿');
  await page.locator('#comparisonRole').selectOption('reference');
  await page.locator('#viewPrevious').click();
  await expect(page.locator('#photoCode')).toHaveText('photo-2');
  await expect(page.locator('#historyNote')).toHaveText('第二张：保留构图，只去背景纹理。');
  await page.locator('#returnCurrent').click();
  await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
  await expect(page.locator('#note')).toHaveValue('第二张复评草稿');
  await expect(page.locator('#compareButton')).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('#comparisonRole')).toHaveValue('reference');
  await expect(page.locator('#referenceCaption')).toHaveText('参考图 / photo-3');
  await page.locator('#note').fill('第二张确认：纹理已去掉');
  await page.locator('#submitButton').click();await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const {receipt}=await readFeedback(loaded.album,f.reviews);
  expect(receipt.photos.find(row=>row.id==='new-photo').note).toBe('第一张的意见，请保留');
  expect(receipt.photos.find(row=>row.id==='second-new-photo').note).toBe('第二张确认：纹理已去掉');
  expect(receipt.photos.find(row=>row.id==='photo-2').note).toBe('');
  await page.reload();await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await expect(page.locator('#note')).toHaveValue('第二张确认：纹理已去掉');
});

test('narrow touch scope tabs and overview return to the last current image without forcing comparison',async({browser},testInfo)=>{
  await addSecondCurrentPhoto();
  const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'dark',reducedMotion:'reduce'}),page=await mobile.newPage();
  try {
    await page.goto(base);await page.locator('#filmstrip [data-photo-id="second-new-photo"]').tap();
    await page.locator('#note').fill('第二张触摸复评');await page.locator('#singleButton').tap();
    for(const scope of ['历史2','参考1','全部5']) {
      await page.getByRole('button',{name:scope,exact:true}).tap();
      await page.getByRole('button',{name:'本轮2',exact:true}).tap();
      await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
      await expect(page.locator('#note')).toHaveValue('第二张触摸复评');
      await expect(page.locator('#singleButton')).toHaveAttribute('aria-pressed','true');
    }
    await page.locator('#overviewButton').tap();await page.locator('#overview [data-photo-id="photo-2"]').tap();
    await page.locator('#returnCurrent').tap();
    await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
    await expect(page.locator('#note')).toHaveValue('第二张触摸复评');
    await expect(page.locator('#singleButton')).toHaveAttribute('aria-pressed','true');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.locator('#revisionCard').scrollIntoViewIfNeeded();await page.screenshot({path:testInfo.outputPath('multi-current-mobile.png')});
  }finally{await mobile.close();}
});

test('all scope preserves the selected image when the manifest starts with a current image',async({page})=>{
  await addSecondCurrentPhoto({currentFirst:true});await page.goto(base);
  await page.locator('#filmstrip [data-photo-id="second-new-photo"]').click();
  await page.locator('#comparisonRole').selectOption('reference');
  await page.getByRole('button',{name:'全部5',exact:true}).click();
  await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
  await page.getByRole('button',{name:'本轮2',exact:true}).click();
  await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
  await expect(page.locator('#comparisonRole')).toHaveValue('reference');
  await expect(page.locator('#compareButton')).toHaveAttribute('aria-pressed','true');
  await page.locator('#viewPrevious').click();
  await page.getByRole('button',{name:'全部5',exact:true}).click();
  await expect(page.locator('#photoCode')).toHaveText('photo-2');
  await page.locator('#returnCurrent').click();
  await expect(page.locator('#photoCode')).toHaveText('second-new-photo');
  await expect(page.locator('#comparisonRole')).toHaveValue('reference');
  await page.getByRole('button',{name:'全部5',exact:true}).click();
  await page.locator('#filmstrip [data-photo-id="new-photo"]').click();
  await page.locator('#viewPrevious').click();await page.locator('#returnCurrent').click();
  await expect(page.locator('#photoCode')).toHaveText('new-photo');
});

test('current round opens alone with pinned feedback, history is read-only and draft survives return and reload',async({page})=>{
  await page.goto(base);
  await expect(page.locator('#filmstrip .thumb')).toHaveCount(1);
  await expect(page.locator('#photoCode')).toHaveText('new-photo');
  await expect(page.locator('#revisionCard')).toContainText('只去纹理，保留颜色。');
  await expect(page.locator('#revisionCard')).toContainText('<img src=x onerror=alert(1)>');
  await expect(page.locator('#revisionCard img')).toHaveCount(0);
  await expect(page.locator('#revisionCard')).not.toContainText('This later receipt');
  await expect(page.locator('#note')).toHaveValue('');
  await page.locator('#note').fill('这次纹理已去掉');
  await page.locator('[data-verdict="selected"]').click();
  await page.getByRole('button',{name:'查看上一版与评价',exact:true}).click();
  await expect(page.locator('#photoCode')).toHaveText('photo-1');
  await expect(page.locator('#historyCard')).toContainText('old-r1');
  expect(await page.locator('#historyCard').evaluate(el=>Boolean(el.compareDocumentPosition(document.getElementById('revisionCard'))&Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await expect(page.locator('#note')).toBeHidden();
  await page.locator('#currentViewport').focus();await page.keyboard.press('3');
  await page.getByRole('button',{name:'回到本轮',exact:true}).click();
  await expect(page.locator('#note')).toHaveValue('这次纹理已去掉');
  await page.reload();await expect(page.locator('#note')).toHaveValue('这次纹理已去掉');
  await page.locator('#submitButton').click();await expect(page.locator('#submissionStatus')).toContainText('已提交');
  const {receipt}=await readFeedback(loaded.album,f.reviews);
  expect(receipt.photos[0].localVerdict).toBeNull();expect(receipt.photos.at(-1).localVerdict).toBe('selected');
});

test('scoped imports skip historical rows and stale context cannot submit',async({page})=>{
  await page.goto(base);await expect(page.locator('#currentImage')).toBeVisible();
  const draft={...submission(loaded.album),draft:true};
  draft.photos[0].note='DO NOT IMPORT HISTORY';draft.photos.at(-1).note='New review imported';
  await page.locator('#importFile').setInputFiles({name:'draft.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(draft))});
  await expect(page.locator('#note')).toHaveValue('New review imported');
  const download=page.waitForEvent('download');await page.locator('#exportButton').click();
  const exported=JSON.parse(await readFile(await(await download).path(),'utf8'));
  expect(exported.photos[0].note).toBe('');
  await page.route('**/api/album',async route=>{const response=await route.fetch();const data=await response.json();data.reviewContext.contextDigest='0'.repeat(64);await route.fulfill({response,json:data});});
  await page.locator('#submitButton').click();await expect(page.locator('#submissionStatus')).toContainText('复评范围已改变');
  expect((await readFeedback(loaded.album,f.reviews)).receipt).toBeNull();
  await expect(page.locator('#note')).toHaveValue('New review imported');
});

test('narrow touch view exposes all scopes and preserves an existing current receipt',async({browser},testInfo)=>{
  const saved=submission(loaded.album,'existing');saved.photos.at(-1).localVerdict='selected';saved.photos.at(-1).note='Existing current review';await saveReceipt(loaded.album,saved,f.reviews);
  const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'dark',reducedMotion:'reduce'}),page=await mobile.newPage();
  try {
    await page.goto(base);await expect(page.locator('#note')).toHaveValue('Existing current review');
    await page.getByRole('button',{name:'历史1',exact:true}).tap();await expect(page.locator('#historyCard')).toBeVisible();
    await page.getByRole('button',{name:'参考2',exact:true}).tap();await expect(page.locator('#filmstrip .thumb')).toHaveCount(2);
    await page.getByRole('button',{name:'全部4',exact:true}).tap();await expect(page.locator('#filmstrip .thumb')).toHaveCount(4);
    await page.getByRole('button',{name:'回到本轮',exact:true}).tap();await expect(page.locator('#note')).toHaveValue('Existing current review');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.locator('#revisionCard').scrollIntoViewIfNeeded();await page.screenshot({path:testInfo.outputPath('revision-mobile.png')});
  }finally{await mobile.close();}
});

test('wider-scope drafts are preserved and visibly blocked instead of entering an endless retry',async({page})=>{
  const pending=submission(loaded.album,'uncertain-old-submit');pending.photos[0].note='Unsaved historical note';
  const state=makeLocalState(loaded.album,pending.photos,pending),key=draftKey(loaded.album);
  await page.addInitScript(({key,state})=>{if(localStorage.getItem(key)===null)localStorage.setItem(key,JSON.stringify(state));},{key,state});
  await page.goto(base);
  await expect(page.locator('#scopeConflict')).toContainText('旧草稿还包含历史或参考图的改动');
  await expect(page.locator('#submitButton')).toBeDisabled();await expect(page.locator('#importButton')).toBeDisabled();
  const download=page.waitForEvent('download');await page.locator('#scopeBackup').click();
  const backup=JSON.parse(await readFile(await(await download).path(),'utf8'));
  expect(backup).toEqual(state);expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),key)).toEqual(state);
  await page.reload();await expect(page.locator('#scopeConflict')).toBeVisible();
  expect((await readFeedback(loaded.album,f.reviews)).receipt).toBeNull();
});

test('existing noncurrent rework remains preserved but cannot become a new scoped AI handoff',async({page})=>{
  const saved=submission(loaded.album,'existing-history-rework');saved.photos[0].localVerdict='rework';saved.photos[0].note='Preserve this old opinion';
  await saveReceipt(loaded.album,saved,f.reviews);await page.goto(base);
  await expect(page.locator('#submissionStatus')).toContainText('旧评价含返修项');await expect(page.locator('#handoffButton')).toBeDisabled();
  await page.locator('#note').fill('New current note');await page.locator('#submitButton').click();
  await expect(page.locator('#submissionStatus')).toContainText('已提交');
  expect((await readFeedback(loaded.album,f.reviews)).receipt.photos[0].note).toBe('Preserve this old opinion');
  await expect(page.locator('#handoffButton')).toBeDisabled();
});
