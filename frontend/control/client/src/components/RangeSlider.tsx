import { useLayoutEffect, useRef } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";

interface RangeSliderProps {
  id: string;
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  format: (value: number) => string;
  onValueChange: (value: number) => void;
  onValueCommit: (value: number) => void;
  className?: string;
}

export function RangeSlider({
  id,
  ariaLabel,
  value,
  min,
  max,
  step,
  disabled = false,
  format,
  onValueChange,
  onValueCommit,
  className = "",
}: RangeSliderProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onValueCommit);
  changeRef.current = onValueCommit;

  useLayoutEffect(() => {
    const input = wrapRef.current?.querySelector<HTMLInputElement>(
      '[data-slot="slider-thumb-input"]',
    );
    if (!input) return;
    input.id = id;
    input.classList.add("range-native");
    const onNativeChange = (event: Event) => {
      const target = event.currentTarget as HTMLInputElement;
      const next = Number(target.value);
      if (Number.isFinite(next)) changeRef.current(next);
    };
    input.addEventListener("change", onNativeChange);
    return () => input.removeEventListener("change", onNativeChange);
  });

  return (
    <div ref={wrapRef} className={`range-slider ${className}`.trim()}>
      <Slider
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        format={(next) => format(Number(next))}
        onValueChange={(next, details) => {
          onValueChange(Number(next));
          if (details && details.source === "agent") onValueCommit(Number(next));
        }}
        onValueCommit={(next) => onValueCommit(Number(next))}
      >
        <SliderControl className="range-control">
          <SliderTrack className="range-track">
            <SliderIndicator className="range-indicator" />
            <SliderThumb aria-label={ariaLabel} className="range-thumb" />
          </SliderTrack>
        </SliderControl>
      </Slider>
    </div>
  );
}
