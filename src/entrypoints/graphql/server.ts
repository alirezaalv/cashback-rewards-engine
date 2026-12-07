// Starts the Apollo GraphQL server.
import { ApolloServer } from '@apollo/server';
import { startStandaloneServer } from '@apollo/server/standalone';

import { Container } from '../container';
import { GraphQLContext, resolvers } from './resolvers';
import { typeDefs } from './schema';

export function createApolloServer(): ApolloServer<GraphQLContext> {
  return new ApolloServer<GraphQLContext>({ typeDefs, resolvers, introspection: true });
}

export async function startServer(
  container: Container,
  port: number,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server = createApolloServer();
  const { url } = await startStandaloneServer(server, {
    listen: { port },
    context: async () => ({ container }),
  });

  return { url, stop: () => server.stop() };
}
