import { useState, type ComponentProps, type ReactElement } from 'react';
import { InfiniteFooter } from './infinite-footer';
import { MakeRoom } from './make-room';

const batchSize = 24;

type Props = Omit<
  ComponentProps<typeof MakeRoom>,
  'surface' | 'order' | 'children'
> & {
  children: ReactElement[];
  filterKey?: string;
};

export function PagedCardGrid({ children, filterKey = '', ...props }: Props) {
  const [page, setPage] = useState({ filterKey, count: batchSize });
  const limit = page.filterKey === filterKey ? page.count : batchSize;
  const visible = children.slice(0, limit);
  return (
    <>
      <MakeRoom
        {...props}
        surface="grid"
        order={visible.map((card) => String(card.key))}
      >
        {visible}
      </MakeRoom>
      <InfiniteFooter
        more={children.length > limit}
        progress={limit}
        load={() => setPage({ filterKey, count: limit + batchSize })}
        label="more cards"
      />
    </>
  );
}
