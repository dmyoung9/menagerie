import type { Meta, StoryObj } from '@storybook/react-vite';
import { Check, Ellipsis, Info } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from '@/components/ui/dialog';
import {
  Drawer,
  DrawerTrigger,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
} from '@/components/ui/drawer';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@/components/ui/tooltip';
import { useIsMobile } from '@/hooks/use-mobile';

const meta = { title: 'Components/Overlays and feedback' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Modal: Story = {
  render: () => (
    <Dialog>
      <DialogTrigger render={<Button />}>Open dialog</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Deployment details</DialogTitle>
          <DialogDescription>
            Example of a task that needs focused attention.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ),
};

export const Confirmation: Story = {
  render: () => (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="destructive" />}>
        Remove example
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove test deployment?</AlertDialogTitle>
          <AlertDialogDescription>
            This example only shows a toast. It won’t remove any files.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep deployment</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => toast.success('Example removed')}
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ),
};

function DrawerExample() {
  const mobile = useIsMobile();
  return (
    <Drawer swipeDirection={mobile ? 'down' : 'right'}>
      <DrawerTrigger render={<Button variant="outline" />}>
        Open responsive drawer
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Configuration</DrawerTitle>
          <DrawerDescription>
            A bottom drawer on phone, a side panel on desktop. Try the viewport
            toolbar.
          </DrawerDescription>
        </DrawerHeader>
      </DrawerContent>
    </Drawer>
  );
}
export const ResponsiveDrawer: Story = { render: () => <DrawerExample /> };

export const SheetPanel: Story = {
  render: () => (
    <Sheet>
      <SheetTrigger render={<Button variant="outline" />}>
        Open sheet
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Model files</SheetTitle>
          <SheetDescription>
            Inspect a file inventory without navigating away.
          </SheetDescription>
        </SheetHeader>
      </SheetContent>
    </Sheet>
  ),
};

function MenuExample() {
  const [checked, setChecked] = useState(true);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="icon" aria-label="Model actions" />
        }
      >
        <Ellipsis aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>Model actions</DropdownMenuLabel>
          <DropdownMenuItem onClick={() => toast('Opened example details')}>
            Details
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem
            checked={checked}
            onCheckedChange={setChecked}
          >
            Track updates
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled>Unavailable action</DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
export const Menu: Story = { render: () => <MenuExample /> };

export const TooltipAndToasts: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-2">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="icon"
              aria-label="Model format help"
            />
          }
        >
          <Info aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>GGUF is a model file format</TooltipContent>
      </Tooltip>
      <Button variant="outline" onClick={() => toast.success('Settings saved')}>
        <Check /> Success toast
      </Button>
      <Button
        variant="destructive"
        onClick={() =>
          toast.error('The example job failed', {
            description: 'No live job was started.',
          })
        }
      >
        Error toast
      </Button>
    </div>
  ),
};
