/**
 * لمسة نور — Interactive Video Player Controller (external script for strict CSP)
 */

const video = document.getElementById('demoVideo');
const chapterButtons = Array.from(document.querySelectorAll('[data-seek]'));

function setActiveChapter(currentSec) {
  let activeIdx = 0;
  for (let i = 0; i < chapterButtons.length; i++) {
    if (currentSec >= Number(chapterButtons[i].dataset.seek)) activeIdx = i;
  }
  chapterButtons.forEach((b, idx) => b.classList.toggle('is-active', idx === activeIdx));
}

function seekAndPlay(targetSec) {
  if (!video) return;
  const doSeek = () => {
    video.currentTime = targetSec;
    setActiveChapter(targetSec);
    video.play().catch(() => {});
  };
  if (video.readyState >= 1) {
    doSeek();
  } else {
    video.addEventListener('loadedmetadata', doSeek, { once: true });
    video.load();
  }
}

chapterButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    seekAndPlay(Number(btn.dataset.seek) || 0);
  });
});

if (video) {
  video.addEventListener('timeupdate', () => {
    setActiveChapter(video.currentTime || 0);
  });
}
