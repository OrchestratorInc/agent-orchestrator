import { Children, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from "react";

type MarkProps = { x: number; y: number; title: ReactNode; children?: ReactNode };

/** One numbered point on an Annotated screenshot; Annotated draws it. */
export function Mark(_: MarkProps) {
  return null;
}

/** A screenshot with numbered pins, explained in a list under it. x and y are percentages of the image. */
export function Annotated({
  src,
  alt,
  width,
  height,
  caption,
  children,
}: {
  src: string;
  alt: string;
  width: number;
  height: number;
  caption?: ReactNode;
  children?: ReactNode;
}) {
  const marks = Children.toArray(children).filter((child): child is ReactElement<MarkProps> => isValidElement(child));
  return (
    <figure className="docs-annotated not-prose">
      <div className="docs-annotated-frame">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} width={width} height={height} loading="lazy" decoding="async" />
        {marks.map((mark, index) => (
          <span
            key={index}
            className="docs-annotated-pin"
            data-n={index + 1}
            style={{ left: `${mark.props.x}%`, "--pin-y": `${mark.props.y}%` } as CSSProperties}
            aria-hidden="true"
          >
            {index + 1}
          </span>
        ))}
      </div>
      {caption && <figcaption className="docs-annotated-caption">{caption}</figcaption>}
      {marks.length > 0 && (
        <ol className="docs-annotated-legend">
          {marks.map((mark, index) => (
            <li key={index} data-n={index + 1}>
              <span className="docs-annotated-number" aria-hidden="true">
                {index + 1}
              </span>
              <span>
                <span className="docs-annotated-title">{mark.props.title}</span>
                {mark.props.children && <span className="docs-annotated-text">{mark.props.children}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </figure>
  );
}
