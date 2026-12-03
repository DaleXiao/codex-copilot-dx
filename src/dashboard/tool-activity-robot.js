(() => {
  const asset = new URL(document.currentScript.src);
  asset.pathname = "/tool-activity-robot.webp";
  const frameWidth = 384, frameHeight = 244, columns = 8, frames = 64;
  const loopSeconds = 3.76;

  globalThis.ccdxToolRobot = (context, ready) => {
    let atlas;
    // The dashboard allows same-origin fetches and restricts img sources to
    // data URLs. Decode the lazy asset for canvas without changing that policy.
    void fetch(asset.href, { redirect: "error" }).then(async response => {
      if (!response.ok) return;
      atlas = await createImageBitmap(await response.blob());
      ready();
    }).catch(() => {});
    return (_style, { time, width, height, dpr }) => {
      if (!atlas) return;
      const frame = Math.floor(time * frames / loopSeconds) % frames;
      const scale = Math.min(width / frameWidth, height / frameHeight);
      const w = frameWidth * scale, h = frameHeight * scale;
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.drawImage(atlas, (frame % columns) * frameWidth, Math.floor(frame / columns) * frameHeight,
        frameWidth, frameHeight, (width - w) / 2, (height - h) / 2, w, h);
    };
  };
})();
