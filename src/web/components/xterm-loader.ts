// Loads xterm.js and its fit add-on (milestone M21). The terminal panel
// imports this file dynamically, so pages without a terminal never download
// xterm.js or its stylesheet.
import '@xterm/xterm/css/xterm.css';

export { Terminal, type ITheme } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
