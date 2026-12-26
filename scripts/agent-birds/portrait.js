import { portraitStudio } from '../../packages/bird-core/index.js';

const studio = portraitStudio(document.createElement('canvas'));
window.prepare = studio.prepare;
window.paint = studio.paint;
