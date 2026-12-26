import { useEffect, useState } from "react";
import { GrooveMark, GroovePrint } from "./GrooveMark";

export type ArtworkKind = "row" | "card" | "playlist" | "queue";

interface ArtworkProps {
  url?: string;
  kind?: ArtworkKind;
  className?: string;
}

export function Artwork({ url, kind = "row", className = "" }: ArtworkProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
  }, [url]);

  const showImage = Boolean(url) && loaded && !failed;
  const artClass =
    kind === "row"
      ? "art row-art"
      : kind === "card"
        ? "art card-art"
        : kind === "playlist"
          ? "art playlist-cover-art"
          : "art row-art";

  return (
    <span className={`${artClass} ${className}`.trim()}>
      {url ? (
        <img
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          decoding="async"
          src={url}
          hidden={failed}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0) setLoaded(true);
            else setFailed(true);
          }}
          onError={() => setFailed(true)}
        />
      ) : null}
      <span className="art-fallback" aria-hidden="true" hidden={showImage}>
        {kind === "card" ? <GroovePrint className="groove-print" /> : <GrooveMark className="groove-mark" />}
      </span>
    </span>
  );
}

interface CoverArtworkProps {
  image?: string;
  alt: string;
  imageId?: string;
  fallbackId?: string;
  className?: string;
  fallbackText?: string;
}

export function CoverArtwork({
  image,
  alt,
  imageId,
  fallbackId,
  className = "",
  fallbackText,
}: CoverArtworkProps) {
  const [loaded, setLoaded] = useState("");
  const [previous, setPrevious] = useState("");
  const showImage = Boolean(image && loaded === image);

  useEffect(() => {
    if (!image) setLoaded("");
    if (!previous) return;
    const timer = setTimeout(() => setPrevious(""), 440);
    return () => clearTimeout(timer);
  }, [image, previous]);

  const underlay = image && (showImage ? previous : loaded);
  const showFallback = !showImage && !underlay;
  return (
    <div className={`artwork ${className}`.trim()}>
      {underlay && <img className="previous-cover" src={underlay} alt="" referrerPolicy="no-referrer" />}
      <img
        key={image}
        id={imageId}
        alt={alt}
        referrerPolicy="no-referrer"
        decoding="async"
        src={image || undefined}
        hidden={!showImage}
        onLoad={() => {
          if (image && image !== loaded) {
            setPrevious(loaded);
            setLoaded(image);
          }
        }}
        onError={() => { setLoaded(""); setPrevious(""); }}
      />
      <div id={fallbackId} className="artwork-fallback" aria-hidden={showFallback ? false : true} hidden={!showFallback}>
        <GroovePrint className="groove-print artwork-print" />
        <GrooveMark className="groove-mark artwork-mark" />
        <span>{fallbackText || "Album artwork unavailable"}</span>
      </div>
    </div>
  );
}

interface MiniArtworkProps {
  image?: string;
  alt: string;
}

export function MiniArtwork({ image, alt }: MiniArtworkProps) {
  const [loaded, setLoaded] = useState("");
  const [previous, setPrevious] = useState("");
  const showImage = Boolean(image && loaded === image);

  useEffect(() => {
    if (!image) setLoaded("");
    if (!previous) return;
    const timer = setTimeout(() => setPrevious(""), 440);
    return () => clearTimeout(timer);
  }, [image, previous]);

  const underlay = image && (showImage ? previous : loaded);
  const showFallback = !showImage && !underlay;
  return (
    <span className="mini-artwork-wrap">
      {underlay ? (
        <img className="previous-mini-artwork" src={underlay} alt="" aria-hidden="true" referrerPolicy="no-referrer" />
      ) : null}
      {image ? (
        <img
          key={image}
          id="mini-artwork"
          alt={alt}
          referrerPolicy="no-referrer"
          decoding="async"
          src={image}
          hidden={!showImage}
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth > 0) {
              if (image && image !== loaded) {
                setPrevious(loaded);
                setLoaded(image);
              }
            } else {
              setLoaded("");
              setPrevious("");
            }
          }}
          onError={() => {
            setLoaded("");
            setPrevious("");
          }}
        />
      ) : (
        <img id="mini-artwork" alt={alt} hidden />
      )}
      <span
        id="mini-artwork-fallback"
        className="mini-artwork-fallback"
        aria-hidden={showFallback ? false : true}
        hidden={!showFallback}
      >
        <GrooveMark />
      </span>
    </span>
  );
}
