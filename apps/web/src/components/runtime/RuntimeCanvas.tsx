import { createContext, useLayoutEffect, useState, type ReactNode } from 'react';
import type { Screen } from '../../types/scada';
import { fitCanvas } from './display';
import { boardStyle } from '../symbols/boardTheme';

export const RuntimeMode = createContext<{ display: boolean; online: boolean } | null>(null);

export function RuntimeCanvas({ screen, scale, children, display }: {
  screen: Screen;
  scale: number;
  children: ReactNode;
  display: boolean;
}) {
  return <div className="relative shrink-0 overflow-hidden" inert={display}
    style={{ width: screen.width * scale, height: screen.height * scale }}>
    <div className="relative origin-top-left overflow-hidden" data-runtime-canvas={screen.id}
      style={{ ...boardStyle(screen.content.theme), width: screen.width, height: screen.height, backgroundColor: screen.background, transform: 'scale(' + scale + ')' }}>
      {children}
    </div>
  </div>;
}

export function PopupCanvas({ screen, children }: { screen: Screen; children: ReactNode }) {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const resize = () => setScale(Math.min(1, fitCanvas(screen, window.innerWidth * .9 - 28, window.innerHeight * .88 - 76)));
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [screen]);
  return <RuntimeCanvas screen={screen} scale={scale} display={false}>{children}</RuntimeCanvas>;
}
