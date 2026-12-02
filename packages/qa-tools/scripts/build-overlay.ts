import { writeFile } from 'node:fs/promises';
import { overlayScriptPath, renderInputOverlay } from '../src/browser/overlay.js';

await writeFile(overlayScriptPath(), `${renderInputOverlay()}\n`, 'utf8');
