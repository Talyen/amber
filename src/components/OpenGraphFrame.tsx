import { ImageResponse } from "next/og";
import type { CSSProperties, ReactNode } from "react";

export const openGraphSize = { width: 1200, height: 630 };

const canvas = {
  width: "100%",
  height: "100%",
  display: "flex",
  backgroundColor: "#0B0C0E",
  color: "#F2F2F3",
} satisfies CSSProperties;

export function OpenGraphFrame({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{
      ...canvas,
      flexDirection: "column",
      justifyContent: "space-between",
      fontFamily: "system-ui, -apple-system, sans-serif",
      padding: "56px 64px",
      ...style,
    }}>
      {children}
    </div>
  );
}

export function fallbackImage(title: string, typography: Pick<CSSProperties, "fontSize" | "fontWeight" | "fontFamily">) {
  return new ImageResponse(
    <div style={{ ...canvas, alignItems: "center", justifyContent: "center", ...typography }}>{title}</div>,
    openGraphSize
  );
}
