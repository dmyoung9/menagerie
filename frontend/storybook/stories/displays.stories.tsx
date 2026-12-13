import type { Meta, StoryObj } from '@storybook/react-vite';
import { Box, CircleAlert, FileText, Server } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, XAxis } from 'recharts';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from '@/components/ui/chart';
import { CodeBlock } from '@/components/ui/code-block';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import {
  Progress,
  ProgressLabel,
  ProgressValue,
} from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

const meta = { title: 'Components/Content and data' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const BadgesAndAlerts: Story = {
  render: () => (
    <div className="max-w-lg space-y-4">
      <div className="flex flex-wrap gap-2">
        <Badge>Ready</Badge>
        <Badge variant="secondary">Stopped</Badge>
        <Badge variant="outline">GGUF</Badge>
        <Badge variant="destructive">Failed</Badge>
      </div>
      <Alert>
        <Server aria-hidden="true" />
        <AlertTitle>Engine installed</AlertTitle>
        <AlertDescription>
          It’s now available when you create a deployment.
        </AlertDescription>
      </Alert>
      <Alert variant="destructive">
        <CircleAlert aria-hidden="true" />
        <AlertTitle>Files missing</AlertTitle>
        <AlertDescription>
          The deployment still exists. Restore its exact files before loading
          it.
        </AlertDescription>
      </Alert>
    </div>
  ),
};

export const CardsAndItems: Story = {
  render: () => (
    <Card className="max-w-lg">
      <CardHeader>
        <CardTitle>Example model</CardTitle>
        <CardDescription>Model inventory</CardDescription>
        <CardAction>
          <Badge variant="outline">Installed</Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ItemGroup>
          <Item variant="outline">
            <ItemMedia variant="icon">
              <FileText aria-hidden="true" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>example-q4.gguf</ItemTitle>
              <ItemDescription>4.1 GiB</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button variant="outline" size="sm">
                Inspect
              </Button>
            </ItemActions>
          </Item>
        </ItemGroup>
      </CardContent>
      <Separator />
      <CardFooter>
        <Button>Deploy model</Button>
      </CardFooter>
    </Card>
  ),
};

export const EmptyLoadingAndProgress: Story = {
  render: () => (
    <div className="grid max-w-3xl gap-4 sm:grid-cols-2">
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Box aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>No installed models</EmptyTitle>
          <EmptyDescription>Discover a model to get started.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline">Browse models</Button>
        </EmptyContent>
      </Empty>
      <div className="space-y-4 rounded-lg border bg-card p-4">
        <div role="status" aria-label="Loading models" className="space-y-2">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-3/4" />
        </div>
        <Progress value={62}>
          <ProgressLabel>Downloading example</ProgressLabel>
          <ProgressValue />
        </Progress>
      </div>
    </div>
  ),
};

export const TableExample: Story = {
  render: () => (
    <Table>
      <TableCaption>Installed files (example)</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>File</TableHead>
          <TableHead>Format</TableHead>
          <TableHead className="text-right">Size</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell>example-q4.gguf</TableCell>
          <TableCell>GGUF</TableCell>
          <TableCell className="text-right">4.1 GiB</TableCell>
        </TableRow>
        <TableRow>
          <TableCell>example-q8.gguf</TableCell>
          <TableCell>GGUF</TableCell>
          <TableCell className="text-right">7.8 GiB</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  ),
};

export const TelemetryChart: Story = {
  render: () => (
    <ChartContainer
      className="h-60 w-full max-w-xl"
      config={{ memory: { label: 'Memory (GiB)', color: 'var(--chart-2)' } }}
    >
      <BarChart
        accessibilityLayer
        data={[
          { time: '12:00', memory: 4 },
          { time: '12:01', memory: 8 },
          { time: '12:02', memory: 7 },
        ]}
      >
        <CartesianGrid vertical={false} />
        <XAxis dataKey="time" tickLine={false} axisLine={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="memory" fill="var(--color-memory)" radius={4} />
      </BarChart>
    </ChartContainer>
  ),
};

export const Code: Story = {
  render: () => (
    <CodeBlock
      lineNumbers
      title="API request"
      text={'{\n  "model": "example-model",\n  "stream": true\n}'}
      language="json"
    />
  ),
};
