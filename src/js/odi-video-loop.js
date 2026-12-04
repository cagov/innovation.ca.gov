// odi-video-loop
//
// Progressive enhancement for autoplaying looped videos authored in WordPress
// as a Custom HTML block (currently the Engaged participation visualization on
// /testing-page/).
//
// WordPress strips <script> from block content, so this behavior cannot live
// alongside the markup it drives. The block ships a <video> and a hidden
// <button class="odi-viz__toggle">; this module reveals the button and wires
// it up.
//
// Two things this is responsible for:
//   1. WCAG 2.2.2 (Pause, Stop, Hide) - a looping animation longer than five
//      seconds needs a way to stop it. The button is the mechanism.
//   2. prefers-reduced-motion - hold on the poster frame instead of autoplaying,
//      and let the reader opt in.
//
// The markup carries `autoplay` so the video still plays with JS unavailable.
// In that state there is no pause control, which is why the button must be
// revealed here rather than being hidden by default in CSS.

const SELECTOR = ".odi-viz";

/** @param {HTMLElement} wrap */
function enhance(wrap) {
  const video = wrap.querySelector("video");
  const button = wrap.querySelector(".odi-viz__toggle");
  if (!video || !button) return;

  const sync = () => {
    const paused = video.paused;
    button.textContent = paused ? "Play animation" : "Pause animation";
    // aria-pressed tracks "is the animation stopped", so a screen reader
    // announces the state rather than just the next action.
    button.setAttribute("aria-pressed", String(paused));
  };

  button.addEventListener("click", () => {
    if (video.paused) {
      const played = video.play();
      // Safari rejects play() if the tab is backgrounded; ignore it rather
      // than surfacing an unhandled rejection.
      if (played) played.catch(() => {});
    } else {
      video.pause();
    }
  });

  video.addEventListener("play", sync);
  video.addEventListener("pause", sync);

  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (calm.matches) {
    video.removeAttribute("autoplay");
    video.pause();
  } else if (video.paused) {
    // Start playback here as well as via the markup's `autoplay`. WordPress
    // has dropped that attribute from the block before, and without it the
    // page renders a frozen poster frame.
    const played = video.play();
    if (played) played.catch(() => {});
  }

  button.hidden = false;
  sync();
}

function init() {
  document.querySelectorAll(SELECTOR).forEach(enhance);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
