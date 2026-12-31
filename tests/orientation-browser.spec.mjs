import {test,expect} from '@playwright/test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadAlbum} from '../src/manifest.mjs';
import {createAlbumServer} from '../src/server.mjs';
import {saveReceipt,readFeedback,readReceiptById} from '../src/review-store.mjs';
import {submission} from './fixtures.mjs';
import {generateDemo} from '../scripts/demo.mjs';

async function writeOrientedAlbum(page,directory) {
  const encoded=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=160;
    const ctx=canvas.getContext('2d');ctx.fillStyle='#f4eee1';ctx.fillRect(0,0,320,160);
    ctx.fillStyle='#4a7980';ctx.fillRect(20,20,70,120);
    ctx.fillStyle='#d48058';ctx.beginPath();ctx.arc(230,80,50,0,Math.PI*2);ctx.fill();
    return canvas.toDataURL('image/jpeg',.9).split(',')[1];
  });
  const jpeg=Buffer.from(encoded,'base64'),bytes=new Map(),photos=[];
  for(let orientation=1;orientation<=8;orientation++) {
    // One EXIF SHORT orientation entry; the original encoded pixels stay 320x160.
    const exif=Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex');
    exif.writeUInt16LE(orientation,28);
    const id=`orientation-${orientation}`,file=`${id}.jpg`;
    const image=Buffer.concat([jpeg.subarray(0,2),exif,jpeg.subarray(2)]);bytes.set(id,image);
    await writeFile(join(directory,file),image);
    photos.push({id,file,title:id,...(orientation!==1?{referenceId:'orientation-1'}:{}),focusBox:[.1,.1,.6,.6]});
  }
  const manifestPath=join(directory,'album.json'),reviewsDirectory=join(directory,'reviews');
  await writeFile(manifestPath,JSON.stringify({schemaVersion:1,id:'oriented-images',revision:'1',title:'方向测试 · 合成几何图',photos}));
  return {manifestPath,reviewsDirectory,bytes,photos};
}

test('EXIF 6 旋转图的圈选按显示方向提交归一化坐标，原图不变',async({page})=>{
  const directory=await mkdtemp(join(tmpdir(),'image-pick-oriented-annotation-'));
  let server;
  try {
    const {manifestPath,reviewsDirectory,bytes}=await writeOrientedAlbum(page,directory);
    const loaded=await loadAlbum(manifestPath);
    server=createAlbumServer({...loaded,reviewsDirectory});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('#overviewButton').click();
    await page.locator('.grid-photo[data-photo-id="orientation-6"]').click();
    const image=page.locator('#currentImage');
    await expect.poll(()=>image.evaluate(img=>[img.naturalWidth,img.naturalHeight])).toEqual([160,320]);
    await expect(page.locator('#annotateButton')).toBeEnabled();
    await page.locator('#annotateButton').click();
    const {x,y,width,height}=await image.boundingBox();
    expect(width/height).toBeCloseTo(.5,2);
    const box=[.2,.15,.7,.6],note='保留图形左侧的留白。';
    await page.mouse.move(x+box[0]*width,y+box[1]*height);
    await page.mouse.down();
    await page.mouse.move(x+box[2]*width,y+box[3]*height,{steps:8});
    await page.mouse.up();
    await page.locator('#annotationList textarea').fill(note);
    await page.locator('#submitButton').click();
    await expect(page.locator('#submissionStatus')).toContainText('已提交');
    const {receipt}=await readFeedback(loaded.album,reviewsDirectory);
    const row=receipt.photos.find(photo=>photo.id==='orientation-6');
    expect(row.annotations).toHaveLength(1);
    expect(row.annotations[0].note).toBe(note);
    expect(row.annotations[0].box).toHaveLength(4);
    for(const [i,value] of row.annotations[0].box.entries()) {
      const axis=i%2===0?width:height;
      expect(Math.abs(value-box[i])*axis).toBeLessThanOrEqual(1);
    }
    expect(await readFile(join(directory,'orientation-6.jpg'))).toEqual(bytes.get('orientation-6'));
  } finally {
    if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await rm(directory,{recursive:true,force:true});
  }
});

for(const narrow of [false,true])test(`oriented JPEGs keep decoded proportions and original evidence (${narrow?'narrow touch':'desktop'})`,async({browser},testInfo)=>{
  const directory=await mkdtemp(join(tmpdir(),'image-pick-orientation-'));
  const context=await browser.newContext(narrow?{viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'dark',reducedMotion:'reduce'}:{viewport:{width:1440,height:960}});
  const page=await context.newPage();let server;
  const activate=locator=>narrow?locator.tap():locator.click();
  try {
    const {manifestPath,reviewsDirectory,bytes,photos}=await writeOrientedAlbum(page,directory);
    const loaded=await loadAlbum(manifestPath),originalDigest=loaded.album.manifestDigest;
    const payload=submission(loaded.album,'original-review');
    payload.photos[5].localVerdict='rework';payload.photos[5].note='Keep the original image and this submitted note';
    const originalReceipt=await saveReceipt(loaded.album,payload,reviewsDirectory);
    server=createAlbumServer({...loaded,reviewsDirectory});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const base=`http://127.0.0.1:${server.address().port}`;
    await page.goto(base);
    const assertFull=async(selector,width,height)=>{
      const image=page.locator(selector);
      await expect(image).toBeVisible();
      await expect.poll(()=>image.evaluate(img=>[img.naturalWidth,img.naturalHeight])).toEqual([width,height]);
      const rect=await image.boundingBox(),viewport=await image.locator('..').boundingBox();
      expect(rect.width/rect.height).toBeCloseTo(width/height,2);
      expect(rect.x).toBeGreaterThanOrEqual(viewport.x-1);expect(rect.y).toBeGreaterThanOrEqual(viewport.y-1);
      expect(rect.x+rect.width).toBeLessThanOrEqual(viewport.x+viewport.width+1);
      expect(rect.y+rect.height).toBeLessThanOrEqual(viewport.y+viewport.height+1);
    };
    for(let orientation=1;orientation<=8;orientation++) {
      await activate(page.locator('#overviewButton'));
      await activate(page.locator(`.grid-photo[data-photo-id="orientation-${orientation}"]`));
      await expect(page.locator('#photoCode')).toHaveText(`orientation-${orientation}`);
      const rotated=orientation>=5;
      await assertFull('#currentImage',rotated?160:320,rotated?320:160);
    }
    await activate(page.locator('#overviewButton'));await activate(page.locator('.grid-photo[data-photo-id="orientation-6"]'));
    await expect(page.locator('#note')).toHaveValue(payload.photos[5].note);
    await page.locator('#note').fill('A new draft must not rewrite the original receipt');
    await activate(page.locator('#compareButton'));
    await assertFull('#currentImage',160,320);await assertFull('#referenceImage',320,160);
    await expect(page.locator('#photoMeta')).toContainText('160 × 320');
    await page.screenshot({path:testInfo.outputPath(`oriented-compare-${narrow?'mobile':'desktop'}.png`)});
    await activate(page.locator('#faceButton'));
    const zoomed=await page.locator('#currentImage').boundingBox();
    expect(zoomed.width/zoomed.height).toBeCloseTo(.5,2);
    if(!narrow) {
      // Reach a pan boundary, then reverse immediately using the decoded shape.
      await activate(page.locator('#zoomIn'));await activate(page.locator('#zoomIn'));
      const viewport=await page.locator('#currentViewport').boundingBox();
      const x=viewport.x+viewport.width/2,y=viewport.y+viewport.height/2;
      await page.mouse.move(x,y);await page.mouse.down();
      await page.mouse.move(x,y+1000);
      const edge=await page.locator('#currentImage').boundingBox();
      await page.mouse.move(x,y+980);await page.mouse.up();
      const reversed=await page.locator('#currentImage').boundingBox();
      expect(reversed.y).toBeLessThan(edge.y-10);
      expect(reversed.width/reversed.height).toBeCloseTo(.5,2);
    }
    await activate(page.locator('#fitButton'));await assertFull('#currentImage',160,320);
    const downloadPromise=page.waitForEvent('download');await activate(page.locator('#downloadImage'));
    const download=await downloadPromise;
    expect(await readFile(await download.path())).toEqual(bytes.get('orientation-6'));
    await page.reload();await expect(page.locator('#currentImage')).toBeVisible();
    await activate(page.locator('#overviewButton'));await activate(page.locator('.grid-photo[data-photo-id="orientation-6"]'));
    await expect(page.locator('#note')).toHaveValue('A new draft must not rewrite the original receipt');
    expect((await readFeedback(loaded.album,reviewsDirectory)).receipt).toEqual(originalReceipt);
    expect((await loadAlbum(manifestPath)).album.manifestDigest).toBe(originalDigest);
    for(const photo of photos)expect(await readFile(join(directory,photo.file))).toEqual(bytes.get(photo.id));
  } finally {
    await context.close();
    if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    await rm(directory,{recursive:true,force:true});
  }
});

test.describe('focus mode recovery',()=>{
  let directory,context,page,server,loaded,manifestPath,reviewsDirectory;
  test.beforeEach(async({browser})=>{
    directory=await mkdtemp(join(tmpdir(),'image-pick-focus-'));
    manifestPath=await generateDemo(directory);loaded=await loadAlbum(manifestPath);
    reviewsDirectory=join(directory,'reviews');
    server=createAlbumServer({...loaded,reviewsDirectory});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    context=await browser.newContext({viewport:{width:1024,height:768},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
    page=await context.newPage();await page.goto(`http://127.0.0.1:${server.address().port}`);
    await expect(page.locator('#currentImage')).toBeVisible();
  });
  test.afterEach(async()=>{
    if(context)await context.close();
    if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    if(directory)await rm(directory,{recursive:true,force:true});
  });

  test('focus mode keeps the current and reference images visible',async({},testInfo)=>{
    await page.locator('#compareButton').tap();
    await expect(page.locator('#referenceImage')).toBeVisible();
    await page.locator('#focusButton').tap();
    await expect(page.locator('.review-panel')).toBeHidden();
    await page.screenshot({path:testInfo.outputPath('focused-comparison.png')});
    for(const selector of ['#currentImage','#referenceImage']) {
      await expect.poll(()=>page.locator(selector).evaluate(img=>{
        const rect=img.getBoundingClientRect();return rect.width*rect.height;
      })).toBeGreaterThan(0);
      await expect(page.locator(selector)).toBeVisible();
    }
  });

  test('focus mode can be exited by touch after rotation without losing feedback',async({},testInfo)=>{
    const originalBytes=await readFile(join(directory,'circle.png'));
    await page.locator('#note').fill('Original acknowledged opinion');
    await page.locator('[data-verdict="rework"]').tap();
    await page.locator('#submitButton').tap();
    await expect(page.locator('#submissionStatus')).toContainText('已提交');
    const originalReceipt=(await readFeedback(loaded.album,reviewsDirectory)).receipt;
    await page.locator('#note').fill('New draft waiting while the screen rotates');
    await page.locator('#focusButton').tap();
    await page.setViewportSize({width:768,height:1024});
    await expect(page.locator('#album')).toHaveClass(/focus/);
    expect(await page.locator('#note').inputValue()).toBe('New draft waiting while the screen rotates');
    expect((await readFeedback(loaded.album,reviewsDirectory)).receipt).toEqual(originalReceipt);
    await page.screenshot({path:testInfo.outputPath('focused-portrait-exit.png')});
    await expect(page.locator('#focusButton')).toBeVisible();
    await page.locator('#focusButton').tap();
    await expect(page.locator('#album')).not.toHaveClass(/focus/);
    await expect(page.locator('#note')).toHaveValue('New draft waiting while the screen rotates');
    await page.locator('#note').fill('Continued review after leaving focus');
    await page.locator('[data-verdict="selected"]').tap();
    await page.locator('#submitButton').tap();
    await expect(page.locator('#submissionStatus')).toContainText('已提交');
    const latest=(await readFeedback(loaded.album,reviewsDirectory)).receipt;
    expect(latest.submissionId).not.toBe(originalReceipt.submissionId);
    expect(latest.photos[0].note).toBe('Continued review after leaving focus');
    expect(latest.photos[0].localVerdict).toBe('selected');
    expect(await readReceiptById(loaded.album,reviewsDirectory,originalReceipt.submissionId)).toEqual(originalReceipt);
    expect(await readFile(join(directory,'circle.png'))).toEqual(originalBytes);
    expect((await loadAlbum(manifestPath)).album.manifestDigest).toBe(loaded.album.manifestDigest);
  });
});
