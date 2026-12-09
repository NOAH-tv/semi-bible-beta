/* Local recordings only. Listening never marks a verse read or uploads audio. */
const VoiceLibrary = (() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const finite = n => typeof n === 'number' && Number.isFinite(n);
  const time = n => `${Math.floor(Math.max(0,n)/60)}:${String(Math.floor(Math.max(0,n)%60)).padStart(2,'0')}`;
  const ref = (book, chapter, verse) => `${book.name} ${chapter}${book.id === 19 ? '편' : '장'}${verse ? ` ${verse}절` : ''}`;

  function buildLibrary(records, bible) {
    const canon = new Map(bible.map(b => [b.id,b])), chapters = new Map();
    const newer = (a,b) => !b || (a.ts > b.ts || a.ts === b.ts && a.recordId.localeCompare(b.recordId) > 0);
    function add(r,p,start,end) {
      const book = canon.get(Number(p.book)), chapter = Number(p.chapter), verse = Number(p.verse) || null;
      const verses = book?.chapters[String(chapter)];
      if (!verses || verse && !verses.some(v => v.v === verse)) return;
      const k = `${book.id}:${chapter}`, unit = {key:`${k}:${verse || 0}`,book:book.id,chapter,verse,
        recordId:r.id,audio:r.audio,ts:finite(r.ts)?r.ts:0,start,end,
        ref:ref(book,chapter,verse),text:verse ? verses.find(v=>v.v===verse).t : verses.map(v=>v.t).join('\n')};
      if (!chapters.has(k)) chapters.set(k,{whole:null,verses:new Map()});
      const group = chapters.get(k);
      if (!verse) { if (newer(unit,group.whole)) group.whole=unit; }
      else if (newer(unit,group.verses.get(verse))) group.verses.set(verse,unit);
    }
    for (const r of records) {
      if (r.kind!=='read' || r.script || r.discarded || !r.audio?.size || typeof r.id!=='string') continue;
      const end=finite(r.duration)&&r.duration>0?r.duration:null;
      if (r.continuous) {
        for (const p of r.passages || []) {
          // Do not invent timestamps for damaged/imported segment metadata.
          if (!p.verse || !finite(p.start) || !finite(p.end) || p.start<0 || p.end-p.start<0.02 || end!==null&&p.end>end+0.05) continue;
          add(r,p,p.start,Math.min(p.end,end??p.end));
        }
      } else add(r,r,0,end);
    }
    // Untimed chapter recordings cannot be spliced with verse takes without repeating words.
    const queue=[...chapters.values()].flatMap(c=>c.whole?[c.whole]:[...c.verses.values()])
      .sort((a,b)=>a.book-b.book || a.chapter-b.chapter || (a.verse||0)-(b.verse||0));
    return bible.filter(b=>queue.some(u=>u.book===b.id)).map(b=>({id:b.id,name:b.name,chapters:b.chapters,queue:queue.filter(u=>u.book===b.id)}));
  }

  function resumePosition(queue,saved) {
    if (!queue.length || !saved || saved.finished) return {index:0,offset:0};
    const index=queue.findIndex(u=>u.key===saved.key);
    if (index<0) return {index:0,offset:0};
    const u=queue[index],same=u.recordId===saved.recordId && u.start===saved.start;
    const max=u.end===null?Infinity:Math.max(0,u.end-u.start-0.01);
    return {index,offset:same&&finite(saved.offset)?Math.max(0,Math.min(saved.offset,max)):0};
  }

  function createPlayer(queue,{contextFactory=()=>new (window.AudioContext||window.webkitAudioContext)(),onChange=()=>{},onError=()=>{},position={index:0,offset:0},rate=1}={}) {
    let index=position.index||0,offset=position.offset||0,speed=rate,playing=false,loading=false,finished=false;
    let context=null,source=null,buffer=null,bufferId=null,started=0,epoch=0,timer=null,closed=false;
    const length=()=>{const u=queue[index];return u?Math.max(0,Math.min(u.end??Infinity,bufferId===u.recordId?buffer.duration:Infinity)-u.start):0;};
    const elapsed=()=>Math.min(length(),Math.max(0,offset+(playing?(context.currentTime-started)*speed:0)));
    const state=()=>({index,offset:elapsed(),duration:length(),playing,loading,finished,rate:speed,unit:queue[index]});
    const emit=()=>onChange(state());
    function halt(){if(source){source.onended=null;try{source.stop();}catch{}source.disconnect();source=null;}clearInterval(timer);timer=null;}
    function pause(){if(closed)return;offset=elapsed();epoch++;halt();playing=false;loading=false;emit();}
    async function play(next=index,at=offset) {
      if(closed||!queue.length)return;
      pause();if(finished&&next===index){next=0;at=0;}finished=false;
      index=Math.max(0,Math.min(next,queue.length-1));offset=Math.max(0,finite(at)?at:0);
      const ticket=++epoch,u=queue[index];loading=true;emit();
      try {
        if(!context){context=contextFactory();context.onstatechange=()=>{if(playing&&context.state!=='running')pause();};}
        if ('audioSession' in navigator) try{navigator.audioSession.type='playback';}catch{}
        await context.resume();
        if(ticket!==epoch||closed)return;
        if(bufferId!==u.recordId){const bytes=await u.audio.arrayBuffer();if(ticket!==epoch||closed)return;const decoded=await context.decodeAudioData(bytes);if(ticket!==epoch||closed)return;buffer=decoded;bufferId=u.recordId;}
        const seconds=length();if(!finite(seconds)||seconds<0.02)throw Error('empty_audio');
        if(offset>=seconds-0.01)offset=0;
        source=context.createBufferSource();source.buffer=buffer;source.playbackRate.value=speed;source.connect(context.destination);
        started=context.currentTime;loading=false;playing=true;
        source.onended=()=>{if(ticket!==epoch||closed)return;halt();playing=false;offset=seconds;
          if(index+1<queue.length){index++;offset=0;emit();void play(index,0);}
          else{finished=true;emit();}
        };
        source.start(0,u.start+offset,seconds-offset);timer=setInterval(emit,200);emit();
      }catch(error){if(ticket!==epoch||closed)return;halt();playing=false;loading=false;emit();onError(error);}
    }
    function select(next,auto=playing||loading){if(next<0||next>=queue.length)return;pause();index=next;offset=0;finished=false;emit();if(auto)void play(index,0);}
    function seek(value){const auto=playing||loading;pause();const limit=length();offset=Math.max(0,Math.min(Number(value)||0,finite(limit)?Math.max(0,limit-0.01):0));finished=false;emit();if(auto)void play(index,offset);}
    function setRate(value){if(![0.75,1,1.25,1.5,2].includes(value))return;const auto=playing||loading;pause();speed=value;emit();if(auto)void play(index,offset);}
    function dispose(){if(closed)return;pause();closed=true;epoch++;if(context){context.onstatechange=null;context.close().catch(()=>{});}buffer=null;bufferId=null;}
    return {state,play,pause,select,seek,setRate,dispose};
  }

  let books=[],selected=null,player=null,unmount=null;
  const glyph=(path)=>`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7">${path}</svg>`;
  const playIcon=glyph('<path d="m9 5 11 7-11 7Z"/>'),pauseIcon=glyph('<path d="M8 5v14M16 5v14"/>');
  const prevIcon=glyph('<path d="M5 5v14M19 5 8 12l11 7Z"/>'),nextIcon=glyph('<path d="M19 5v14M5 5l11 7L5 19Z"/>');
  function markup(records,bible,load) {
    books=buildLibrary(records,bible);
    if(!books.length)return '<section class="voice-library"><h1>내 목소리 성경</h1><div class="empty"><h2>아직 이어 들을 말씀이 없어요</h2><p>성경 화면에서 말씀을 녹음하면 이곳에 모여요.</p><button class="primary" data-nav="bible">성경에서 녹음하기</button></div></section>';
    if(!books.some(b=>b.id===selected))selected=Number(load('pilsa-library-book',19));
    if(!books.some(b=>b.id===selected))selected=books[0].id;
    const b=books.find(b=>b.id===selected);
    return `<section class="voice-library" aria-label="내 목소리 성경 이어 듣기"><div class="library-heading"><h1>내 목소리 성경</h1><label>성경<select id="library-book">${books.map(v=>`<option value="${v.id}"${v.id===selected?' selected':''}>${escape(v.name)}</option>`).join('')}</select></label></div>
      <div class="library-layout"><aside class="library-player"><h2 id="library-ref"></h2><p id="library-mode" class="muted"></p><p id="library-status" role="status" aria-live="polite"></p>
      <div class="library-controls"><button id="library-prev" aria-label="이전 녹음 구간">${prevIcon}</button><button id="library-play" class="library-play" aria-label="이어 듣기 재생">${playIcon}</button><button id="library-next" aria-label="다음 녹음 구간">${nextIcon}</button></div>
      <label class="sr-only" for="library-seek">현재 녹음 구간 재생 위치</label><input id="library-seek" type="range" min="0" max="1" value="0" step="0.1"><div id="library-time" class="library-time">0:00</div>
      <details class="library-settings"><summary>재생 설정</summary><div class="library-options"><label>배속<select id="library-rate">${[0.75,1,1.25,1.5,2].map(r=>`<option value="${r}"${r===Number(load('pilsa-library-rate',1))?' selected':''}>${r}×</option>`).join('')}</select></label><label>이동<select id="library-chapter">${[...new Set(b.queue.map(u=>u.chapter))].map(c=>`<option value="${c}">${c}${b.id===19?'편':'장'}</option>`).join('')}</select></label></div>
      <label class="library-follow"><input id="library-follow" type="checkbox" checked>본문 따라가기</label>
      <div class="library-help"><p>녹음한 말씀만 성경 순서대로 재생해요. 같은 구절은 최신 녹음을 사용하며, 장 전체 녹음이 있으면 그 녹음을 우선해요. 시간 정보가 없는 장 녹음은 장 전체 본문을 보여줘요.</p><p>듣던 위치는 이 기기에 저장돼요. 화면을 나가면 재생을 멈춰요.</p></div></details></aside>
      <section class="library-reader-shell" aria-label="재생 중인 말씀 본문"><div class="library-reader-title" id="library-chapter-title"></div><div id="library-reader" tabindex="0" aria-label="성경 본문"></div></section></div></section>`;
  }

  function mount(root,{load,save}) {
    const b=books.find(b=>b.id===selected);if(!b||!root.querySelector('#library-play'))return;
    const $=id=>root.querySelector('#'+id), stored=load('pilsa-library-progress',{});
    const progress=stored&&typeof stored==='object'&&!Array.isArray(stored)?stored:{},saved=progress[b.id];
    let lastIndex=-1,lastChapter=null,lastSaved=0,status='',lastPlaying=false;
    const position=resumePosition(b.queue,saved),rate=Number(load('pilsa-library-rate',1));
    function checkpoint(s,force=false){if(!s.unit||!force&&Date.now()-lastSaved<2000)return;lastSaved=Date.now();progress[b.id]={key:s.unit.key,recordId:s.unit.recordId,start:s.unit.start,offset:s.offset,finished:s.finished};save('pilsa-library-progress',progress);}
    function draw(s){
      const u=s.unit;if(!u)return;
      $('library-play').innerHTML=s.playing||s.loading?pauseIcon:playIcon;
      $('library-play').setAttribute('aria-label',s.playing||s.loading?'이어 듣기 일시 정지':s.finished?'처음부터 다시 듣기':'이어 듣기 재생');
      $('library-prev').disabled=s.index===0;$('library-next').disabled=s.index===b.queue.length-1;
      $('library-seek').disabled=!finite(s.duration)||s.duration<=0;
      $('library-seek').max=finite(s.duration)?s.duration:1;$('library-seek').value=s.offset;
      $('library-time').textContent=`${time(s.offset)} / ${finite(s.duration)?time(s.duration):'—'}`;
      const message=s.finished?'모든 녹음을 다 들었어요.':s.loading?'목소리를 불러오는 중…':`${s.index+1} / ${b.queue.length}개 구간${s.playing?' · 듣는 중':''}`;
      if(status!==message){$('library-status').textContent=message;status=message;}
      if(lastIndex!==s.index){
        $('library-ref').textContent=u.ref;$('library-mode').textContent=u.verse?'녹음한 구절을 따라가요':'장 전체 녹음 · 구절별 시간 정보 없음';
        $('library-chapter').value=u.chapter;
        if(lastChapter!==u.chapter){lastChapter=u.chapter;$('library-chapter-title').textContent=ref(b,u.chapter,null);
          $('library-reader').innerHTML=b.chapters[String(u.chapter)].map(v=>`<p data-library-verse="${v.v}"><span class="library-verse-number">${v.v}</span><span>${escape(v.t)}</span></p>`).join('');
        }
        $('library-reader').classList.toggle('library-whole-chapter',!u.verse);
        root.querySelectorAll('[data-library-verse]').forEach(e=>{const active=Number(e.dataset.libraryVerse)===u.verse;e.classList.toggle('current',active);if(active)e.setAttribute('aria-current','true');else e.removeAttribute('aria-current');});
        if($('library-follow').checked){const target=root.querySelector('[data-library-verse="'+(u.verse||1)+'"]');if(target)$('library-reader').scrollTo({top:Math.max(0,target.offsetTop-$('library-reader').clientHeight*.25),behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});}
        lastIndex=s.index;checkpoint(s,true);
      }
      checkpoint(s,s.finished||lastPlaying!==s.playing);lastPlaying=s.playing;
    }
    player=createPlayer(b.queue,{position,rate:[0.75,1,1.25,1.5,2].includes(rate)?rate:1,onChange:draw,onError:()=>{$('library-status').textContent='이 녹음을 재생하지 못했어요. 다시 누르거나 다음 구간으로 이동해 주세요.';}});
    $('library-play').onclick=()=>{const s=player.state();if(s.playing||s.loading)player.pause();else void player.play();};
    $('library-prev').onclick=()=>player.select(player.state().index-1);
    $('library-next').onclick=()=>player.select(player.state().index+1);
    $('library-seek').onchange=()=>player.seek(Number($('library-seek').value));
    $('library-rate').onchange=()=>{const value=Number($('library-rate').value);player.setRate(value);save('pilsa-library-rate',value);};
    $('library-chapter').onchange=()=>player.select(b.queue.findIndex(u=>u.chapter===Number($('library-chapter').value)));
    // Switching books is handled by the owning app so its back navigation stays intact.
    $('library-book').onchange=()=>{const id=Number($('library-book').value);release();selected=id;save('pilsa-library-book',id);root.dispatchEvent(new CustomEvent('voice-library-book',{bubbles:true}));};
    const hide=()=>{if(document.hidden)checkpoint(player.state(),true);},leave=()=>checkpoint(player.state(),true);
    document.addEventListener('visibilitychange',hide);window.addEventListener('pagehide',leave);
    unmount=()=>{checkpoint(player.state(),true);document.removeEventListener('visibilitychange',hide);window.removeEventListener('pagehide',leave);};
    draw(player.state());
  }
  function release(){if(!player)return;unmount?.();unmount=null;player.dispose();player=null;}
  return {buildLibrary,resumePosition,createPlayer,markup,mount,release};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=VoiceLibrary;
