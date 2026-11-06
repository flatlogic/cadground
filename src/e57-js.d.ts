declare module "e57-js" {
  export const E57: {
    Init(): Promise<void>;
    LibE57: Record<string, unknown> & {
      Point: new () => Record<string, unknown>;
    };
  };

  export class E57Reader {
    constructor(path: string);
    static FromBuffer(buffer: Uint8Array): E57Reader;
    GetHeader(): unknown;
    GetData3DCount(): number;
    GetImage2DCount(): number;
    GetScan(index: number): {
      GetHeader(): Record<string, unknown>;
      ScanPoints(
        chunkSize: number,
        callback: (chunk: {
          size(): number;
          get(index: number): Record<string, unknown>;
        }) => void,
        applyPose?: boolean,
      ): void;
    };
    GetImage(index: number): {
      GetHeader(): Record<string, unknown>;
      Extension(): string;
      ReadImage(): Promise<Uint8Array>;
      Release(bytes: Uint8Array): void;
    };
    Close(): void;
  }

  export class E57Writer {
    constructor(path: string);
    static ToBuffer(): E57Writer;
    AddScan(scan: E57WriterScan): Promise<number>;
    AddScanSync(scan: E57WriterScan): number;
    Close(): Uint8Array | undefined;
  }

  export class E57WriterScan {
    GetHeader(): Record<string, any>;
    AddPoint(point: Record<string, any>): void;
    Destroy(): void;
  }
}
