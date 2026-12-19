'use client';

import * as React from 'react';
import { Check, ChevronsUpDown, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { useStores } from '@/contexts/store-context';
import { useStoreSelection } from '@/contexts/store-selection-context';
import { cn } from '@/lib/utils';
import { Badge } from './badge';

export function StoreSelector() {
  const { stores, loading } = useStores();
  const { selectedStoreIds, setSelectedStoreIds } = useStoreSelection();
  const [open, setOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');

  const selectableStores = React.useMemo(
    () => stores.filter(s => !s.isAdmin && !s.isMaster && s.id !== 'master'),
    [stores]
  );

  const filteredStores = React.useMemo(() => {
    if (!searchQuery.trim()) return selectableStores;
    const q = searchQuery.toLowerCase();
    return selectableStores.filter(s => (s.name || '').toLowerCase().includes(q));
  }, [selectableStores, searchQuery]);

  const toggleStore = (storeId: string) => {
    setSelectedStoreIds((prev) =>
      prev.includes(storeId)
        ? prev.filter((id) => id !== storeId)
        : [...prev, storeId]
    );
  };

  const handleSelectAll = () => {
    if (selectedStoreIds.length === selectableStores.length) {
      setSelectedStoreIds([]);
    } else {
      setSelectedStoreIds(selectableStores.map(s => s.id));
    }
  };

  const getSelectionText = () => {
    if (selectedStoreIds.length === 0) return "店舗を選択...";
    if (selectableStores.length > 0 && selectedStoreIds.length === selectableStores.length) return "すべての店舗";
    if (selectedStoreIds.length === 1) {
      return stores.find(s => s.id === selectedStoreIds[0])?.name || "1店舗選択中";
    }
    return `${selectedStoreIds.length}店舗選択中`;
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-[300px] justify-between"
          disabled={loading || selectableStores.length === 0}
        >
          <span className="truncate">{getSelectionText()}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0" align="start">
        <div className="flex flex-col">
          <div className="flex items-center border-b px-3">
            <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" />
            <input
              type="text"
              placeholder="店舗を検索..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="flex h-10 w-full rounded-md bg-transparent py-2 text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="max-h-[300px] overflow-y-auto p-1">
            {filteredStores.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                店舗が見つかりません。
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleSelectAll}
                  className="relative flex w-full cursor-pointer select-none items-center rounded-sm px-2 py-2 text-sm outline-none hover:bg-accent hover:text-accent-foreground text-left"
                >
                  <div
                    className={cn(
                      'mr-2 flex h-4 w-4 items-center justify-center rounded-sm border border-primary',
                      selectableStores.length > 0 && selectedStoreIds.length === selectableStores.length
                        ? 'bg-primary text-primary-foreground'
                        : 'opacity-50 [&_svg]:invisible'
                    )}
                  >
                    <Check className="h-4 w-4" />
                  </div>
                  <span>すべて選択</span>
                  <Badge variant="outline" className="ml-auto">{selectableStores.length}</Badge>
                </button>
                {filteredStores.map((store) => (
                  <button
                    key={store.id}
                    type="button"
                    onClick={() => toggleStore(store.id)}
                    className="relative flex w-full cursor-pointer select-none items-center rounded-sm px-2 py-2 text-sm outline-none hover:bg-accent hover:text-accent-foreground text-left"
                  >
                    <div
                      className={cn(
                        'mr-2 flex h-4 w-4 items-center justify-center rounded-sm border border-primary',
                        selectedStoreIds.includes(store.id)
                          ? 'bg-primary text-primary-foreground'
                          : 'opacity-50 [&_svg]:invisible'
                      )}
                    >
                      <Check className="h-4 w-4" />
                    </div>
                    <span>{store.name}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
