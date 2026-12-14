// Task display names from https://huggingface.co/api/tasks (Hub task taxonomy).
// Icon paths from IBM Carbon Icons (Apache-2.0; see /licenses/IBM-Carbon-Apache-2.0.txt).
export const hubTaskLabels = {
  'any-to-any': 'Any-to-Any',
  'audio-classification': 'Audio Classification',
  'audio-text-to-text': 'Audio-Text-to-Text',
  'audio-to-audio': 'Audio-to-Audio',
  'automatic-speech-recognition': 'Automatic Speech Recognition',
  'depth-estimation': 'Depth Estimation',
  'document-question-answering': 'Document Question Answering',
  'feature-extraction': 'Feature Extraction',
  'fill-mask': 'Fill-Mask',
  'image-classification': 'Image Classification',
  'image-feature-extraction': 'Image Feature Extraction',
  'image-segmentation': 'Image Segmentation',
  'image-text-to-image': 'Image-Text-to-Image',
  'image-text-to-text': 'Image-Text-to-Text',
  'image-text-to-video': 'Image-Text-to-Video',
  'image-to-3d': 'Image-to-3D',
  'image-to-image': 'Image-to-Image',
  'image-to-text': 'Image-to-Text',
  'image-to-video': 'Image-to-Video',
  'keypoint-detection': 'Keypoint Detection',
  'mask-generation': 'Mask Generation',
  'object-detection': 'Object Detection',
  'question-answering': 'Question Answering',
  'reinforcement-learning': 'Reinforcement Learning',
  'sentence-similarity': 'Sentence Similarity',
  summarization: 'Summarization',
  'table-question-answering': 'Table Question Answering',
  'tabular-classification': 'Tabular Classification',
  'tabular-regression': 'Tabular Regression',
  'text-classification': 'Text Classification',
  'text-generation': 'Text Generation',
  'text-ranking': 'Text Ranking',
  'text-to-3d': 'Text-to-3D',
  'text-to-image': 'Text-to-Image',
  'text-to-speech': 'Text-to-Speech',
  'text-to-video': 'Text-to-Video',
  'token-classification': 'Token Classification',
  translation: 'Translation',
  'unconditional-image-generation': 'Unconditional Image Generation',
  'video-classification': 'Video Classification',
  'video-text-to-text': 'Video-Text-to-Text',
  'video-to-video': 'Video-to-Video',
  'visual-document-retrieval': 'Visual Document Retrieval',
  'visual-question-answering': 'Visual Question Answering',
  'zero-shot-classification': 'Zero-Shot Classification',
  'zero-shot-image-classification': 'Zero-Shot Image Classification',
  'zero-shot-object-detection': 'Zero-Shot Object Detection',
} as const;

export const carbonTaskPaths: Readonly<Record<string, readonly string[]>> = {
  'image-text-to-text': [
    'm29.707 19.293l-3-3a1 1 0 0 0-1.414 0L16 25.586V30h4.414l9.293-9.293a1 1 0 0 0 0-1.414M19.586 28H18v-1.586l5-5L24.586 23ZM26 21.586L24.414 20L26 18.414L27.586 20ZM20 13v-2h-2.142a4 4 0 0 0-.425-1.019l1.517-1.517l-1.414-1.414l-1.517 1.517A4 4 0 0 0 15 8.142V6h-2v2.142a4 4 0 0 0-1.019.425L10.464 7.05L9.05 8.464l1.517 1.517A4 4 0 0 0 10.142 11H8v2h2.142a4 4 0 0 0 .425 1.019L9.05 15.536l1.414 1.414l1.517-1.517a4 4 0 0 0 1.019.425V18h2v-2.142a4 4 0 0 0 1.019-.425l1.517 1.517l1.414-1.414l-1.517-1.517A4 4 0 0 0 17.858 13Zm-6 1a2 2 0 1 1 2-2a2.003 2.003 0 0 1-2 2',
    'M12 30H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10h-2V4H6v24h6Z',
  ],
  'text-generation': [
    'M25 12h-5v2h5a1 1 0 0 1 1 1v2h-4a3.003 3.003 0 0 0-3 3v1a3.003 3.003 0 0 0 3 3h6v-9a3.003 3.003 0 0 0-3-3m-3 10a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1h4v3Zm-6 2h2L12 7h-2L4 24h2l1.694-5h6.613Zm-7.629-7l2.497-7.371h.266L13.63 17Z',
  ],
  'automatic-speech-recognition': [
    'M23 14v3a7 7 0 0 1-14 0v-3H7v3a9 9 0 0 0 8 8.94V28h-4v2h10v-2h-4v-2.06A9 9 0 0 0 25 17v-3Z',
    'M16 22a5 5 0 0 0 5-5V7a5 5 0 0 0-10 0v10a5 5 0 0 0 5 5M13 7a3 3 0 0 1 6 0v10a3 3 0 0 1-6 0Z',
  ],
  'audio-text-to-text': [
    'M23 14v3a7 7 0 0 1-14 0v-3H7v3a9 9 0 0 0 8 8.94V28h-4v2h10v-2h-4v-2.06A9 9 0 0 0 25 17v-3Z',
    'M16 22a5 5 0 0 0 5-5V7a5 5 0 0 0-10 0v10a5 5 0 0 0 5 5M13 7a3 3 0 0 1 6 0v10a3 3 0 0 1-6 0Z',
  ],
  'text-to-speech': [
    'm27.16 8.08l-1.53 1.29a10 10 0 0 1-.29 13.23l1.47 1.4a12 12 0 0 0 .35-15.88Z',
    'M21.58 12a6 6 0 0 1-.18 7.94l1.47 1.36a8 8 0 0 0 .23-10.59ZM18 30a1 1 0 0 1-.71-.3L9.67 22H3a1 1 0 0 1-1-1V11a1 1 0 0 1 1-1h6.67l7.62-7.7a1 1 0 0 1 1.41 0a1 1 0 0 1 .3.7v26a1 1 0 0 1-1 1M4 20h6.08a1 1 0 0 1 .71.3L17 26.57V5.43l-6.21 6.27a1 1 0 0 1-.71.3H4Z',
  ],
  'text-to-image': [
    'M19 14a3 3 0 1 0-3-3a3 3 0 0 0 3 3m0-4a1 1 0 1 1-1 1a1 1 0 0 1 1-1',
    'M26 4H6a2 2 0 0 0-2 2v20a2 2 0 0 0 2 2h20a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2m0 22H6v-6l5-5l5.59 5.59a2 2 0 0 0 2.82 0L21 19l5 5Zm0-4.83l-3.59-3.59a2 2 0 0 0-2.82 0L18 19.17l-5.59-5.59a2 2 0 0 0-2.82 0L6 17.17V6h20Z',
  ],
  'image-to-text': [
    'M4 20v2h4.586L2 28.586L3.414 30L10 23.414V28h2v-8zm15-6a3 3 0 1 0-3-3a3 3 0 0 0 3 3m0-4a1 1 0 1 1-1 1a1 1 0 0 1 1-1',
    'M26 4H6a2 2 0 0 0-2 2v10h2V6h20v15.17l-3.59-3.59a2 2 0 0 0-2.82 0L18 19.17L11.83 13l-1.414 1.416L14 18l2.59 2.59a2 2 0 0 0 2.82 0L21 19l5 5v2H16v2h10a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2',
  ],
  'image-text-to-image': [
    'M19 14a3 3 0 1 0-3-3a3 3 0 0 0 3 3m0-4a1 1 0 1 1-1 1a1 1 0 0 1 1-1',
    'M26 4H6a2 2 0 0 0-2 2v20a2 2 0 0 0 2 2h20a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2m0 22H6v-6l5-5l5.59 5.59a2 2 0 0 0 2.82 0L21 19l5 5Zm0-4.83l-3.59-3.59a2 2 0 0 0-2.82 0L18 19.17l-5.59-5.59a2 2 0 0 0-2.82 0L6 17.17V6h20Z',
  ],
  'video-text-to-text': [
    'M21 26H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h17a2 2 0 0 1 2 2v4.06l5.42-3.87A1 1 0 0 1 30 9v14a1 1 0 0 1-1.58.81L23 19.94V24a2 2 0 0 1-2 2M4 8v16h17v-6a1 1 0 0 1 1.58-.81L28 21.06V10.94l-5.42 3.87A1 1 0 0 1 21 14V8Z',
  ],
  'audio-classification': [
    'M28 14.005h-1v-12h-2v12h-1a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h1v10h2v-10h1a2.003 2.003 0 0 0 2-2v-2a2 2 0 0 0-2-2m0 4h-4v-2h4Zm-10-12h-1v-4h-2v4h-1a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h1v18h2v-18h1a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2m0 4h-4v-2h4Zm-10 10H7v-18H5v18H4a2 2 0 0 0-2 2v2a2 2 0 0 0 2 2h1v4h2v-4h1a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2m0 4H4v-2h4Z',
  ],
  'any-to-any': [
    'M27 3H5a2 2 0 0 0-2 2v22a2 2 0 0 0 2 2h22a2.003 2.003 0 0 0 2-2V5a2 2 0 0 0-2-2m0 6H17V5h10ZM15 27h-4v-4h4Zm0-6h-4v-4h4Zm-6 0H5v-4h4Zm2-6v-4h10v4Zm0-6V5h4v4Zm12 2h4v4h-4ZM9 5v10H5V5ZM5 23h4v4H5Zm12 4V17h10.001l.001 10Z',
  ],
};
