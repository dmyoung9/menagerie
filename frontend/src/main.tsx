import { createRoot } from 'react-dom/client';
import App from './App';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import './theme.css';
import './style.css';

createRoot(document.getElementById('root')!).render(
  <TooltipProvider>
    <App />
    <Toaster theme="dark" position="top-right" closeButton duration={4000} />
  </TooltipProvider>,
);
