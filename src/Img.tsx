"use client";
import { useEffect, useRef, useState, type CSSProperties, type SyntheticEvent } from "react";

interface ImgProps {
  src: string;
  alt: string;
  width?: number | string;
  height?: number | string;
  className?: string;
  style?: CSSProperties;
  /** Low-res/blurred placeholder shown until the real image loads. */
  placeholder?: string;
  /** Root margin passed to IntersectionObserver — how far ahead to start loading. Default "200px". */
  rootMargin?: string;
  /** Skip lazy-loading and load immediately (e.g. above-the-fold hero images). */
  eager?: boolean;
  onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void;
  onError?: (e: SyntheticEvent<HTMLImageElement>) => void;
}

/**
 * Lazyloaded image component.
 *
 * Renders a placeholder <img> immediately (so layout/SSR markup is stable
 * and CLS-safe via width/height), then swaps in the real `src` once the
 * element is within `rootMargin` of the viewport using IntersectionObserver.
 *
 * On the server, or in browsers without IntersectionObserver support, the
 * image loads eagerly so content is never hidden.
 */
const Img = ({
  src,
  alt,
  width,
  height,
  className,
  style,
  placeholder,
  rootMargin = "200px",
  eager = false,
  onLoad,
  onError,
}: ImgProps) => {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);

  const shouldLoad =
    eager ||
    typeof window === "undefined" ||
    typeof window.IntersectionObserver === "undefined";

  useEffect(() => {
    if (shouldLoad) {
      setIsVisible(true);
      return;
    }

    const node = imgRef.current;
    if (!node) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsVisible(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin }
    );

    observer.observe(node);
    return () => observer.disconnect();
  }, [shouldLoad, rootMargin]);

  const handleLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    setIsLoaded(true);
    onLoad?.(e);
  };

  const showReal = isVisible;
  const resolvedSrc = showReal ? src : placeholder ?? src;

  return (
    <img
      ref={imgRef}
      src={resolvedSrc}
      alt={alt}
      width={width}
      height={height}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      className={className}
      style={{
        ...style,
        ...(placeholder && !isLoaded
          ? { filter: "blur(12px)", transition: "filter 0.3s ease-out" }
          : { filter: "none", transition: "filter 0.3s ease-out" }),
      }}
      onLoad={handleLoad}
      onError={onError}
    />
  );
};

export default Img;
