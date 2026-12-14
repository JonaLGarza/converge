import { useEffect, useRef } from "react";

const GRID = 24;

/** Placeholder canvas: a dotted grid and a few static shapes. The real renderer is phase 3. */
export function Canvas() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = canvas.getBoundingClientRect();
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      ctx.fillStyle = "#cbd5e1";
      for (let x = GRID; x < width; x += GRID) {
        for (let y = GRID; y < height; y += GRID) ctx.fillRect(x, y, 1.5, 1.5);
      }

      const shapes = [
        { x: 0.2, y: 0.3, w: 140, h: 90, fill: "#6366f1" },
        { x: 0.45, y: 0.5, w: 110, h: 110, fill: "#f59e0b" },
        { x: 0.65, y: 0.25, w: 160, h: 70, fill: "#10b981" },
      ];
      for (const s of shapes) {
        ctx.fillStyle = s.fill;
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.roundRect(s.x * width, s.y * height, s.w, s.h, 10);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  return <canvas ref={ref} className="canvas" aria-label="Collaborative canvas (placeholder)" />;
}
