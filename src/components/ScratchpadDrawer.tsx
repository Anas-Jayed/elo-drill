import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  Eraser,
  GripVertical,
  PenTool,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import { UI_TEXT, type Lang } from '../utils/i18n';

export type ScratchpadTool = 'text' | 'pen' | 'eraser';

export interface PenColorOption {
  id: 'black' | 'blue' | 'red' | 'green';
  hex: string;
  labelEn: string;
  labelFr: string;
}

export const PEN_COLORS: readonly PenColorOption[] = [
  { id: 'black', hex: '#0F172A', labelEn: 'Black', labelFr: 'Noir' },
  { id: 'blue', hex: '#2563EB', labelEn: 'Blue', labelFr: 'Bleu' },
  { id: 'red', hex: '#DC2626', labelEn: 'Red', labelFr: 'Rouge' },
  { id: 'green', hex: '#16A34A', labelEn: 'Green', labelFr: 'Vert' },
];

interface StrokePoint {
  x: number;
  y: number;
}

interface Stroke {
  points: StrokePoint[];
  color: string;
  width: number;
  isEraser: boolean;
}

interface ScratchpadDrawerProps {
  isOpen: boolean;
  onToggle: () => void;
  lang: Lang;
}

const MIN_WIDTH = 280;
const MAX_WIDTH = 680;
const DEFAULT_WIDTH = 360;

export function ScratchpadDrawer({ isOpen, onToggle, lang }: ScratchpadDrawerProps) {
  const t = UI_TEXT[lang];
  const [width, setWidth] = useState<number>(DEFAULT_WIDTH);
  const [tool, setTool] = useState<ScratchpadTool>('text');
  const [penColor, setPenColor] = useState<string>(PEN_COLORS[0].hex);
  const [notes, setNotes] = useState<string>('');
  const [strokes, setStrokes] = useState<Stroke[]>([]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const activeStrokeRef = useRef<Stroke | null>(null);
  const isResizingRef = useRef(false);
  const resizeStartXRef = useRef(0);
  const resizeStartWidthRef = useRef(DEFAULT_WIDTH);

  const hasContent = notes.trim().length > 0 || strokes.length > 0;

  // Render vector strokes crisply at devicePixelRatio whenever strokes or container size change
  const redrawCanvas = useCallback(
    (extraStroke?: Stroke | null) => {
      const canvas = canvasRef.current;
      const surface = surfaceRef.current;
      if (!canvas || !surface) return;

      const rect = surface.getBoundingClientRect();
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, rect.width, rect.height);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const allStrokes = extraStroke ? [...strokes, extraStroke] : strokes;
      for (const s of allStrokes) {
        if (s.points.length === 0) continue;
        ctx.save();
        ctx.globalCompositeOperation = s.isEraser ? 'destination-out' : 'source-over';
        ctx.strokeStyle = s.color;
        ctx.fillStyle = s.color;
        ctx.lineWidth = s.width;

        if (s.points.length === 1) {
          ctx.beginPath();
          ctx.arc(s.points[0].x, s.points[0].y, s.width / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(s.points[0].x, s.points[0].y);
          for (let i = 1; i < s.points.length; i++) {
            const prev = s.points[i - 1];
            const curr = s.points[i];
            const midX = (prev.x + curr.x) / 2;
            const midY = (prev.y + curr.y) / 2;
            ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);
          }
          const last = s.points[s.points.length - 1];
          ctx.lineTo(last.x, last.y);
          ctx.stroke();
        }
        ctx.restore();
      }
      ctx.restore();
    },
    [strokes]
  );

  useEffect(() => {
    if (!isOpen) return;
    redrawCanvas();
  }, [isOpen, width, redrawCanvas]);

  useEffect(() => {
    if (!isOpen || !surfaceRef.current) return;
    const observer = new ResizeObserver(() => {
      redrawCanvas(activeStrokeRef.current);
    });
    observer.observe(surfaceRef.current);
    return () => observer.disconnect();
  }, [isOpen, redrawCanvas]);

  // Horizontal resize via dragging the left handle
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    isResizingRef.current = true;
    resizeStartXRef.current = e.clientX;
    resizeStartWidthRef.current = width;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizingRef.current) return;
    const delta = resizeStartXRef.current - e.clientX;
    const maxAllowed = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 32));
    const next = Math.max(MIN_WIDTH, Math.min(maxAllowed, resizeStartWidthRef.current + delta));
    setWidth(next);
  };

  const handleResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isResizingRef.current) return;
    isResizingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer already released
    }
  };

  // Pointer drawing handlers
  const getLocalPoint = (e: React.PointerEvent<HTMLCanvasElement>): StrokePoint => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'text') return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getLocalPoint(e);
    const isEraser = tool === 'eraser';
    const stroke: Stroke = {
      points: [pt],
      color: penColor,
      width: isEraser ? 16 : 2.5,
      isEraser,
    };
    activeStrokeRef.current = stroke;
    redrawCanvas(stroke);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeStrokeRef.current) return;
    e.preventDefault();
    activeStrokeRef.current.points.push(getLocalPoint(e));
    redrawCanvas(activeStrokeRef.current);
  };

  const finishStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const current = activeStrokeRef.current;
    if (!current) return;
    activeStrokeRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
    setStrokes((prev) => [...prev, current]);
  };

  const handleUndo = () => {
    setStrokes((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    setNotes('');
    setStrokes([]);
  };

  // Retracted state: unobtrusive floating tab on the right edge
  if (!isOpen) {
    return (
      <button
        type="button"
        data-testid="scratchpad-toggle"
        onClick={onToggle}
        title={`${t.scratchpadTitle} (B)`}
        className="fixed bottom-4 right-4 z-30 flex items-center gap-1.5 rounded-full border border-[#243247] bg-[#111827]/95 px-3 py-2 text-xs font-semibold text-[#CBD5E1] shadow-lg shadow-black/40 backdrop-blur transition-colors hover:border-[#38BDF8]/60 hover:bg-[#172133] hover:text-[#F8FAFC] lg:bottom-auto lg:right-0 lg:top-1/2 lg:-translate-y-1/2 lg:flex-col lg:rounded-l-xl lg:rounded-r-none lg:border-r-0 lg:px-2 lg:py-3"
      >
        <PenTool className="h-4 w-4 text-[#38BDF8]" />
        <span className="tracking-wide lg:[writing-mode:vertical-rl] lg:rotate-180">
          {t.scratchpadTitle}
        </span>
        {hasContent && <span className="h-1.5 w-1.5 rounded-full bg-[#38BDF8]" />}
      </button>
    );
  }

  return (
    <aside
      style={{
        width: `${width}px`,
        maxWidth: 'calc(100vw - 16px)',
        top: 'calc(var(--top-bar-height, 72px) + 12px)',
        height: 'calc(100dvh - var(--top-bar-height, 72px) - 24px)',
        minHeight: '260px',
      }}
      className="fixed right-2 z-40 flex shrink-0 overflow-hidden rounded-xl border border-[#243247] bg-[#111827] shadow-2xl shadow-black/60 lg:sticky lg:z-10 lg:self-start"
      aria-label={t.scratchpadTitle}
    >
      {/* Left Resize Handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t.scratchpadResize}
        title={t.scratchpadResize}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerUp}
        onPointerCancel={handleResizePointerUp}
        className="group flex w-3 shrink-0 cursor-col-resize select-none items-center justify-center border-r border-[#1B2434] bg-[#0B101A] transition-colors hover:bg-[#162235] touch-none"
      >
        <GripVertical className="h-4 w-4 text-[#475569] group-hover:text-[#38BDF8]" />
      </div>

      {/* Main Scratchpad Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Header & Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1B2434] bg-[#0E1523] px-3 py-2">
          <div className="flex items-center gap-1.5">
            <PenTool className="h-3.5 w-3.5 text-[#38BDF8]" />
            <span className="font-display text-xs font-semibold text-[#F8FAFC]">
              {t.scratchpadTitle}
            </span>
          </div>

          <div className="flex items-center gap-1">
            {/* Mode Switcher: Text / Pen / Eraser */}
            <div className="flex items-center rounded-md border border-[#1E293B] bg-[#090D15] p-0.5">
              <button
                type="button"
                onClick={() => setTool('text')}
                title={t.scratchpadTextTool}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  tool === 'text'
                    ? 'bg-[#1D2B42] text-[#F8FAFC]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                <Type className="h-3 w-3" />
                <span>{t.scratchpadTextTool}</span>
              </button>
              <button
                type="button"
                onClick={() => setTool('pen')}
                title={t.scratchpadPenTool}
                className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  tool === 'pen'
                    ? 'bg-[#1D2B42] text-[#F8FAFC]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                <PenTool className="h-3 w-3" />
                <span>{t.scratchpadPenTool}</span>
              </button>
              <button
                type="button"
                onClick={() => setTool('eraser')}
                title={t.scratchpadEraserTool}
                className={`inline-flex items-center rounded px-1.5 py-1 text-[11px] font-medium transition-colors ${
                  tool === 'eraser'
                    ? 'bg-[#1D2B42] text-[#F8FAFC]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                <Eraser className="h-3 w-3" />
              </button>
            </div>

            <button
              type="button"
              onClick={onToggle}
              title={t.scratchpadHide}
              className="rounded-md p-1 text-[#94A3B8] transition-colors hover:bg-[#1B2434] hover:text-[#F8FAFC]"
              aria-label={t.scratchpadHide}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Sub-toolbar: 4 Pen Colors + Undo + Clear */}
        <div className="flex items-center justify-between gap-2 border-b border-[#1B2434] bg-[#0B101A] px-3 py-1.5">
          <div className="flex items-center gap-1.5">
            {PEN_COLORS.map((c) => {
              const selected = penColor === c.hex && tool === 'pen';
              const label = lang === 'fr' ? c.labelFr : c.labelEn;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setPenColor(c.hex);
                    setTool('pen');
                  }}
                  title={label}
                  aria-label={label}
                  className={`flex h-5 w-5 items-center justify-center rounded-full border transition-transform ${
                    selected
                      ? 'scale-110 border-[#38BDF8] ring-2 ring-[#38BDF8]/40'
                      : 'border-[#334155] hover:scale-105'
                  }`}
                  style={{ backgroundColor: c.hex }}
                />
              );
            })}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleUndo}
              disabled={strokes.length === 0}
              title={t.scratchpadUndo}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#94A3B8] transition-colors hover:bg-[#1B2434] hover:text-[#F8FAFC] disabled:opacity-35"
            >
              <Undo2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={handleClear}
              disabled={!hasContent}
              title={t.scratchpadClear}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#94A3B8] transition-colors hover:bg-[#231016] hover:text-[#F87171] disabled:opacity-35"
            >
              <Trash2 className="h-3 w-3" />
              <span>{t.scratchpadClear}</span>
            </button>
          </div>
        </div>

        {/* Blank Paper Surface: Layered Textarea + Vector Drawing Canvas */}
        <div
          ref={surfaceRef}
          className="relative flex-1 overflow-hidden bg-[#F8FAFC]"
        >
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t.scratchpadPlaceholder}
            spellCheck={false}
            className={`h-full w-full resize-none bg-transparent p-3.5 font-mono text-xs leading-relaxed text-[#0F172A] placeholder-[#94A3B8] focus:outline-none ${
              tool === 'text' ? 'pointer-events-auto' : 'pointer-events-none select-none'
            }`}
          />
          <canvas
            ref={canvasRef}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
            className={`absolute inset-0 h-full w-full touch-none ${
              tool === 'text'
                ? 'pointer-events-none'
                : tool === 'eraser'
                  ? 'pointer-events-auto cursor-cell'
                  : 'pointer-events-auto cursor-crosshair'
            }`}
          />
        </div>
      </div>
    </aside>
  );
}
