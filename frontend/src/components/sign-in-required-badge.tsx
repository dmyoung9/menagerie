import { TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';

export function SignInRequiredBadge() {
  return (
    <Badge
      variant="outline"
      className="h-auto min-h-5 border-amber-500/40 bg-amber-500/10 text-amber-800 normal-case dark:text-amber-300"
    >
      <TriangleAlert aria-hidden="true" />
      Sign-in required
    </Badge>
  );
}
