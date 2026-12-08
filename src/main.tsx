import { mountEditor } from './mount';

const dispose = mountEditor();
if (import.meta.hot) import.meta.hot.dispose(dispose);
