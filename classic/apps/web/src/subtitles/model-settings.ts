import { createContext } from 'react';

export const OpenCaptionModelSettings = createContext<(() => void) | null>(null);
