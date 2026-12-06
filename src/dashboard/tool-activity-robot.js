(() => {
  const script = new URL(document.currentScript.src);
  function asset(extension) {
    const url = new URL(script);
    url.pathname = `/tool-activity-robot.${extension}`;
    return fetch(url, { redirect: "error" }).then(response => {
      if (!response.ok) throw new Error("Robot preview unavailable");
      return response.blob();
    });
  }

  globalThis.ccdxToolRobot = (context, ready) => {
    let poster, clip, loading = false, moving = false;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.loop = true;
    video.addEventListener("loadeddata", ready);
    void asset("webp").then(blob => createImageBitmap(blob)).then(image => {
      poster = image;
      ready();
    }).catch(() => {});

    const draw = (_style, { time, width, height, dpr }) => {
      const frame = time > 0 && video.readyState >= 2 && !video.error ? video : poster;
      if (!frame) return;
      const w = frame === video ? video.videoWidth : poster.width;
      const h = frame === video ? video.videoHeight : poster.height;
      const scale = Math.min(width / w, height / h);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.drawImage(frame, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale);
    };

    function play() {
      if (!moving || !clip) return;
      if (!video.src) video.src = URL.createObjectURL(clip);
      void video.play().catch(() => {});
    }
    draw.setPlaying = value => {
      if (moving === value) return;
      moving = value;
      if (!moving) { video.pause();return; }
      if (loading) { play();return; }
      loading = true;
      void asset("mp4").then(blob => { clip = blob;play(); }).catch(() => {});
    };
    return draw;
  };
})();
