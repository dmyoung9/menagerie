import gatewayMark from '../assets/menagerie-arch.svg';
import compactGatewayMark from '../assets/menagerie-arch-compact.svg';

export function BrandIcon({
  size,
  compact = size < 32,
}: {
  size: number;
  compact?: boolean;
}) {
  return (
    <img
      src={compact ? compactGatewayMark : gatewayMark}
      width={size}
      height={size}
      alt=""
    />
  );
}
