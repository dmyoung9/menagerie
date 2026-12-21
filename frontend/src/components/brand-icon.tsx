import gatewayMark from '../assets/menagerie-arch.svg';
import navigationGatewayMark from '../assets/menagerie-arch-navigation.svg';
import compactGatewayMark from '../assets/menagerie-arch-compact.svg';

export function BrandIcon({
  size,
  compact = size < 32,
  navigation = false,
}: {
  size: number;
  compact?: boolean;
  navigation?: boolean;
}) {
  return (
    <img
      src={
        navigation
          ? navigationGatewayMark
          : compact
            ? compactGatewayMark
            : gatewayMark
      }
      width={size}
      height={size}
      alt=""
      className={navigation ? 'shrink-0' : undefined}
    />
  );
}
