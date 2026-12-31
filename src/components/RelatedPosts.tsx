import { useQuery } from "@tanstack/react-query";
import { api, query, type ListPost } from "@/lib/api";
import PostCard from "@/components/PostCard";
import { pickNeighbours, RELATED_COUNT } from "../../api/_related.js";

interface RelatedPostsProps {
  currentPostId: string;
  categoryId: string;
  categoryName: string;
  categorySlug: string;
}

/** The server already picked these for the rendered HTML; reuse them. */
function preloadedRelated(postId: string) {
  const data = window.__PRELOAD__;
  return (data?.post as { id?: string } | undefined)?.id === postId ? data?.related : undefined;
}

const RelatedPosts = ({
  currentPostId,
  categoryId,
  categoryName,
  categorySlug,
}: RelatedPostsProps) => {
  const { data: posts } = useQuery({
    queryKey: ["related-posts", currentPostId, categoryId],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initialData: preloadedRelated(currentPostId) as any[] | undefined,
    // Neighbours by date, not the newest few — see api/_related.js.
    queryFn: async () => {
      const { newer, older } = await api<{ newer: ListPost[]; older: ListPost[] }>(
        `/posts/${currentPostId}/related?${query({ limit: RELATED_COUNT })}`
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return pickNeighbours(newer, older) as any[];
    },
  });

  if (!posts?.length) return null;

  return (
    <section className="mt-16 pt-10 border-t border-border">
      <h2 className="font-display text-2xl font-bold text-foreground mb-6">Related Posts</h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
        {posts.map((post) => (
          <PostCard
            key={post.id}
            title={post.title}
            slug={post.slug}
            excerpt={post.excerpt}
            coverImage={post.cover_image}
            categoryName={categoryName}
            categorySlug={categorySlug}
            createdAt={post.created_at}
          />
        ))}
      </div>
    </section>
  );
};

export default RelatedPosts;
