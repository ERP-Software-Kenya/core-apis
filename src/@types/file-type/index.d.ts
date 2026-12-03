declare module 'file-type' {
  export interface FileTypeResult {
    ext: string;
    mime: string;
  }
  export function fileTypeFromBuffer(input: ArrayBuffer | Uint8Array | Buffer): Promise<FileTypeResult | undefined>;
  export function fileTypeFromStream(stream: unknown): Promise<FileTypeResult | undefined>;
}
