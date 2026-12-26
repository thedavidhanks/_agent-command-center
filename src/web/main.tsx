import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Routes } from './Routes';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/pages.css';
import './styles/runtime.css';
import './styles/setup.css';
import './styles/terminal.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Routes />
  </StrictMode>,
);
