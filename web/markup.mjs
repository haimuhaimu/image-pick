import {MAX_ANNOTATIONS,MAX_ANNOTATION_NOTE} from './annotations.mjs';

export function place(element,[left,top,right,bottom]) {
  Object.assign(element.style,{
    left:left*100+'%',top:top*100+'%',
    width:(right-left)*100+'%',height:(bottom-top)*100+'%',
  });
}

export function alignLayer(layer,image) {
  Object.assign(layer.style,{width:image.style.width,height:image.style.height,transform:image.style.transform});
}

// The overlay lives in the same coordinate system as the decoded <img>.
// Fit, zoom and pan transform both without re-writing any feedback.
export function createMarkup({viewport,image,edit,notify,reveal}) {
  const $=id=>document.getElementById(id);
  const toggle=$('annotateButton'), panel=$('annotationPanel'), list=$('annotationList');
  const layer=document.createElement('div');
  layer.className='annotation-layer';
  image.after(layer);
  // Match the stacked layout in styles.css; short landscape phones use the sidebar.
  const mobile=matchMedia('(max-width: 639px), (max-width: 767px) and (orientation: portrait)');
  function placePanel() {
    // Reparenting the panel on rotation otherwise blurs the editor and
    // leaves it below the fold in the independently scrolling sidebar.
    const editor=list.contains(document.activeElement) ? document.activeElement : null;
    if(mobile.matches) document.querySelector('.viewer').after(panel);
    else document.querySelector('.review-section').after(panel);
    if(editor) {
      editor.focus({preventScroll:true});
      editor.closest('.annotation-row').scrollIntoView({block:'nearest'});
      // In the side-by-side layout the editor can be visible while the
      // bottom navigation is still clipped. Reveal the whole shared row.
      if(!mobile.matches)viewport.closest('.viewer').scrollIntoView({block:'nearest'});
    }
  }
  mobile.addEventListener('change',placePanel);
  placePanel();

  let photoId=null,editable=false,marks=[],hidden=false;
  // null: viewing, -1: new mark, otherwise the index to redraw.
  let drawing=null,drag=null;

  function position() {
    const ready=Boolean(photoId && image.dataset.photoId===photoId && !image.hidden && image.complete && image.naturalWidth);
    layer.hidden=!ready || hidden;
    toggle.disabled=!ready || !editable || (drawing===null && marks.length>=MAX_ANNOTATIONS);
    alignLayer(layer,image);
  }

  function highlight(index) {
    for(const [i,ring] of [...layer.children].entries()) ring.classList.toggle('active',index===i);
    for(const [i,row] of [...list.children].entries()) row.classList.toggle('active',index===i);
  }

  function showMarks(visible) {
    hidden=!visible;
    $('toggleMarks').textContent=hidden?'显示标记':'隐藏标记';
    position();
  }

  function cancelDrag() {
    if(!drag)return;
    drag.preview.remove();
    drag=null;
  }

  function revealIfClipped(index) {
    const rect=layer.children[index].getBoundingClientRect(), view=viewport.getBoundingClientRect();
    if(rect.left<view.left-1||rect.top<view.top-1||rect.right>view.right+1||rect.bottom>view.bottom+1) {
      reveal(marks[index].box);
    }
  }

  function mode(index) {
    cancelDrag();
    drawing=index;
    viewport.classList.toggle('annotating',index!==null);
    toggle.setAttribute('aria-pressed',String(index!==null));
    toggle.querySelector('span').textContent=index===null?'圈选标注':'取消圈选';
    $('currentCaption').textContent=index===null ? (photoId?'当前 / '+photoId:'')
      : (index===-1?'拖动圈出要改的地方':'拖动重画第 '+(index+1)+' 处，保留意见')+' · 点一下可画小圈';
    if(index!==null) {
      highlight(index);
      showMarks(true);
      if(index>=0)revealIfClipped(index);
      viewport.scrollIntoView({block:'nearest'});
    }
    position();
  }

  function select(index,source='list') {
    if(drawing!==null) mode(null);
    showMarks(true);
    const row=list.children[index];
    if(source!=='draw')revealIfClipped(index);
    // Carrying a mark is a review action, not a request to open a touch keyboard.
    const control=row.querySelector(source==='carry'?'button':'textarea');
    control?.focus({preventScroll:true});
    row.scrollIntoView({block:'nearest'});
    if(source==='carry' && index===marks.length-1 && !$('annotationHint').hidden) {
      $('annotationHint').scrollIntoView({block:'nearest'});
    }
    highlight(index);
  }

  function makeRing(box,index) {
    const ring=document.createElement('div');
    ring.className='annotation-ring';
    place(ring,box);
    const pin=document.createElement('button');
    pin.className='annotation-pin';
    pin.setAttribute('aria-label','查看标注 '+(index+1));
    pin.textContent=index+1;
    // Keep both panes aligned when keyboard focus reaches an offscreen pin.
    pin.onfocus=()=>{if(pin.matches(':focus-visible'))revealIfClipped(index);};
    pin.onclick=()=>select(index);
    ring.append(pin);
    return ring;
  }

  function makeRow(mark,index) {
    const row=document.createElement('div');
    row.className='annotation-row';
    const header=document.createElement('div');
    const label=document.createElement('button');
    label.textContent='标注 '+(index+1);
    label.onclick=()=>select(index);
    header.append(label);
    row.append(header);
    if(!editable) {
      const note=document.createElement('p');
      note.textContent=mark.note||'仅圈选，未写意见';
      row.append(note);
      return row;
    }
    const count=document.createElement('span');
    const redraw=document.createElement('button'), remove=document.createElement('button');
    redraw.textContent='重画';
    redraw.setAttribute('aria-label','重画标注 '+(index+1));
    redraw.onclick=()=>mode(index);
    remove.textContent='删除';
    remove.setAttribute('aria-label','删除标注 '+(index+1));
    remove.onclick=()=>{
      mode(null);
      edit({annotations:marks.filter((_,i)=>i!==index)},{removed:index});
      toggle.focus({preventScroll:true});
    };
    header.append(count,redraw,remove);
    const input=document.createElement('textarea');
    input.rows=2;
    input.setAttribute('aria-label','标注 '+(index+1)+' 的修改意见');
    input.placeholder='这里想怎么改？';
    input.value=mark.note;
    input.onfocus=()=>{
      if(drawing!==null) mode(null);
      highlight(index);
      showMarks(true);
      revealIfClipped(index);
    };
    function updateCount(){count.textContent=input.value.length+' / '+MAX_ANNOTATION_NOTE;}
    updateCount();
    input.oninput=()=>{
      if(input.value.length>MAX_ANNOTATION_NOTE) {
        input.value=marks[index].note;
        notify('每处最多 '+MAX_ANNOTATION_NOTE+' 个字符，本次超长输入未保存。');
        return;
      }
      updateCount();
      const annotations=marks.map((item,i)=>i===index?{...item,note:input.value}:item);
      edit({annotations});
    };
    row.append(input);
    return row;
  }

  function render(id,feedback,canEdit) {
    const next=feedback?.annotations??[];
    // Preserve focus, selection and composition while typing. A restored
    // draft, switched photo or changed geometry must refresh the editors.
    // Textareas display LF even for imported CRLF notes. Compare the displayed
    // value without normalizing stored feedback or replacing a live editor.
    const refresh=id!==photoId || canEdit!==editable || next.length!==marks.length ||
      next.some((mark,i)=>mark.box.some((v,j)=>v!==marks[i].box[j]) ||
        (canEdit ? mark.note.replace(/\r\n?/g,'\n')!==list.children[i].querySelector('textarea').value : mark.note!==marks[i].note));
    if(id!==photoId) hidden=false;
    photoId=id;
    editable=canEdit;
    marks=next;
    if(refresh) {
      mode(null);
      layer.replaceChildren(...marks.map(({box},i)=>makeRing(box,i)));
      list.replaceChildren(...marks.map(makeRow));
      panel.hidden=!marks.length;
      $('annotationCount').textContent=marks.length+' / '+MAX_ANNOTATIONS;
      showMarks(!hidden);
    }
    $('annotationHint').hidden=!editable || feedback?.localVerdict==='rework';
    position();
  }

  function start(event) {
    if(drawing===null)return;
    const rect=image.getBoundingClientRect();
    const x=event.clientX-rect.left, y=event.clientY-rect.top;
    if(x<0||x>rect.width||y<0||y>rect.height||image.hidden) {
      notify('从图片里面开始圈选。');
      return;
    }
    const preview=document.createElement('div');
    preview.className='annotation-ring preview';
    layer.append(preview);
    drag={pointer:event.pointerId,rect,preview,left:x,right:x,top:y,bottom:y};
  }

  function move(event) {
    if(!drag || drag.pointer!==event.pointerId)return;
    const {rect}=drag;
    const x=Math.max(0,Math.min(rect.width,event.clientX-rect.left));
    const y=Math.max(0,Math.min(rect.height,event.clientY-rect.top));
    drag.left=Math.min(x,drag.left);
    drag.right=Math.max(x,drag.right);
    drag.top=Math.min(y,drag.top);
    drag.bottom=Math.max(y,drag.bottom);
    place(drag.preview,[drag.left/rect.width,drag.top/rect.height,drag.right/rect.width,drag.bottom/rect.height]);
  }

  function finish(event) {
    if(!drag || drag.pointer!==event.pointerId)return;
    if(event.type!=='pointerup'){cancelDrag();return;}
    move(event);
    const {rect,left,top,right,bottom}=drag;
    cancelDrag();
    const now=image.getBoundingClientRect();
    if(['left','top','width','height'].some(k=>Math.abs(now[k]-rect[k])>1)) {
      notify('图片位置已变，请重新圈选。');
      return;
    }
    // A tap creates a small visible circle. A freehand loop or diagonal
    // drag uses its full extent, including the last pointerup coordinates.
    let radius=Math.min(20,rect.width/10,rect.height/10);
    if(right-left<5 && bottom-top<5) {
      // Moving a fixed circle inward on both axes can leave a corner
      // tap outside it. Keep at least one axis centered on the tap.
      const x=(left+right)/2, y=(top+bottom)/2;
      const edge=Math.max(Math.min(x,rect.width-x),Math.min(y,rect.height-y));
      if(edge<1){notify('太靠近角尖了，请从图内拖动圈选。');return;}
      radius=Math.min(radius,edge);
    }
    const span=(min,max,size)=>{
      const half=Math.min(size/2,max-min<5?radius:(max-min)/2);
      const center=Math.max(half,Math.min(size-half,(min+max)/2));
      return [Math.max(0,(center-half)/size),Math.min(1,(center+half)/size)];
    };
    const [x1,x2]=span(left,right,rect.width), [y1,y2]=span(top,bottom,rect.height);
    const index=drawing===-1?marks.length:drawing;
    const annotations=marks.slice();
    annotations[index]={box:[x1,y1,x2,y2].map(n=>Number(n.toFixed(6))),note:marks[index]?.note??''};
    mode(null);
    edit({annotations});
    if(list.children[index])select(index,'draw');
  }

  toggle.onclick=()=>mode(drawing===null?-1:null);
  $('toggleMarks').onclick=()=>{mode(null);showMarks(hidden);};
  $('markRework').onclick=()=>edit({localVerdict:'rework'});
  return {position,render,start,move,finish,cancelDrag,select,
    get active(){return drawing!==null;},
    cancel:()=>mode(null),
  };
}
