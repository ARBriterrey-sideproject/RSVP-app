"use client";

/**
 * The emoji that float up when a chat keyword arrives or is tapped. One layer
 * over the whole screen, pointer-events off, so it never blocks a tap. Each
 * burst removes itself when its slowest particle has finished.
 *
 * Kept deliberately small: one burst at a time per 700 ms, so a busy room
 * full of "congrats" stays a party rather than a strobe. Nothing at all under
 * reduced motion.
 */

import { useCallback, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { particlesFor, type KeywordEffect } from "@/lib/chat/keywords";

const PARTICLES = 14;
const MIN_GAP_MS = 700;

interface Particle {
  emoji: string;
  dx: number;
  dy: number;
  rotate: number;
  scale: number;
  delay: number;
  duration: number;
}

interface Burst {
  id: number;
  x: number;
  y: number;
  particles: Particle[];
}

export type FireBurst = (effect: KeywordEffect, origin?: { x: number; y: number }) => void;

export function useKeywordBursts(): { fire: FireBurst; layer: React.ReactNode } {
  const reduceMotion = useReducedMotion();
  const [bursts, setBursts] = useState<Burst[]>([]);
  const lastAt = useRef(0);
  const nextId = useRef(0);

  const fire = useCallback<FireBurst>(
    (effect, origin) => {
      if (reduceMotion || typeof window === "undefined") return;
      const now = Date.now();
      if (now - lastAt.current < MIN_GAP_MS) return;
      lastAt.current = now;

      const emoji = particlesFor(effect);
      // Default origin: low and centred, just above the composer.
      const x = origin?.x ?? window.innerWidth / 2;
      const y = origin?.y ?? window.innerHeight * 0.7;
      const particles = Array.from({ length: PARTICLES }, (_, i) => ({
        emoji: emoji[i % emoji.length],
        dx: (Math.random() - 0.5) * 260,
        dy: -(160 + Math.random() * 260),
        rotate: (Math.random() - 0.5) * 120,
        scale: 0.8 + Math.random() * 0.7,
        delay: Math.random() * 0.15,
        duration: 1.1 + Math.random() * 0.7,
      }));
      const id = nextId.current++;
      setBursts((current) => [...current, { id, x, y, particles }]);
      const longest = Math.max(...particles.map((p) => p.delay + p.duration));
      window.setTimeout(() => {
        setBursts((current) => current.filter((b) => b.id !== id));
      }, longest * 1000 + 100);
    },
    [reduceMotion]
  );

  const layer = (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-50 overflow-hidden">
      {bursts.map((burst) =>
        burst.particles.map((p, i) => (
          <motion.span
            key={`${burst.id}-${i}`}
            className="absolute select-none text-2xl leading-none"
            style={{ left: burst.x, top: burst.y, translateX: "-50%", translateY: "-50%" }}
            initial={{ x: 0, y: 0, opacity: 0, scale: 0.4, rotate: 0 }}
            animate={{
              x: p.dx,
              y: p.dy,
              opacity: [0, 1, 1, 0],
              scale: p.scale,
              rotate: p.rotate,
            }}
            transition={{
              duration: p.duration,
              delay: p.delay,
              ease: [0.16, 1, 0.3, 1],
              opacity: { duration: p.duration, delay: p.delay, times: [0, 0.1, 0.65, 1] },
            }}
          >
            {p.emoji}
          </motion.span>
        ))
      )}
    </div>
  );

  return { fire, layer };
}
