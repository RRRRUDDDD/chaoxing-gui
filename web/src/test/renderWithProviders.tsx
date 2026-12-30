import type { ComponentType, PropsWithChildren, ReactElement } from 'react';
import { QueryClient, QueryClientProvider, type DefaultOptions } from '@tanstack/react-query';
import { render, type RenderOptions, type RenderResult } from '@testing-library/react';
import { MemoryRouter, type MemoryRouterProps } from 'react-router-dom';

export function createTestQueryClient(options: DefaultOptions = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        ...options.queries,
      },
      mutations: {
        retry: false,
        ...options.mutations,
      },
    },
  });
}

export const TEST_ROUTER_FUTURE = Object.freeze({
  v7_startTransition: true,
  v7_relativeSplatPath: true,
});

export interface RenderWithProvidersOptions extends Omit<RenderOptions, 'wrapper'> {
  route?: string;
  initialEntries?: MemoryRouterProps['initialEntries'];
  queryClient?: QueryClient;
  wrapper?: ComponentType<PropsWithChildren>;
}

export interface RenderWithProvidersResult extends RenderResult {
  queryClient: QueryClient;
}

export function renderWithProviders(
  ui: ReactElement,
  {
    route = '/',
    initialEntries,
    queryClient = createTestQueryClient(),
    wrapper: OuterWrapper,
    ...renderOptions
  }: RenderWithProvidersOptions = {},
): RenderWithProvidersResult {
  const entries = initialEntries ?? [route];

  function Wrapper({ children }: PropsWithChildren) {
    const content = (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={entries} future={TEST_ROUTER_FUTURE}>
          {children}
        </MemoryRouter>
      </QueryClientProvider>
    );
    return OuterWrapper ? <OuterWrapper>{content}</OuterWrapper> : content;
  }

  return {
    queryClient,
    ...render(ui, { wrapper: Wrapper, ...renderOptions }),
  };
}

export default renderWithProviders;
