import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import App from './App.tsx';
import { initAccentColor } from './utils/accentColor.ts';
import { TooltipPortal } from './components/TooltipPortal.tsx';
import './index.css';

initAccentColor();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* Follows the system's reduced motion setting; index.css does the same for CSS. */}
    <MotionConfig reducedMotion="user">
      <TooltipPortal>
        <App />
      </TooltipPortal>
    </MotionConfig>
  </StrictMode>,
);
