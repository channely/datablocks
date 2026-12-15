import { Background, Controls, MiniMap, ReactFlow } from "@xyflow/react";

// Keep the graph surface independent of the classic editor's store and executable
// blocks. The training pipeline owns its graph, handles and data lifecycle.
export default function Canvas({ controls, miniMap, background, children, ...props }) {
  return (
    <ReactFlow onlyRenderVisibleElements={false} minZoom={0.5} maxZoom={2} {...props}>
      {controls && <Controls {...controls} />}
      {miniMap && <MiniMap {...miniMap} />}
      {background && <Background {...background} />}
      {children}
    </ReactFlow>
  );
}
