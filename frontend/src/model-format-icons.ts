import { Box, Boxes } from 'lucide-react';

export function modelFormatIcon(format: string) {
  switch (format.trim().toLowerCase()) {
    case 'gguf':
      return Box;
    case 'safetensors':
      return Boxes;
    default:
      return undefined;
  }
}
