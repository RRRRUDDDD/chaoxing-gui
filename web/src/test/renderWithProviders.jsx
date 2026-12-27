import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

export function createTestQueryClient(options = {}) {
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

export function renderWithProviders(
  ui,
  {
    route = '/',
    initialEntries,
    queryClient = createTestQueryClient(),
    wrapper: OuterWrapper,
    ...renderOptions
  } = {},
) {
  const entries = initialEntries ?? [route];

  function Wrapper({ children }) {
    const content = (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={entries} future={TEST_ROUTER_FUTURE}>{children}</MemoryRouter>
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
