import { useEffect, useRef, useState } from "react";
import { withNodeWrapper } from "../components/NodeWrapper";
import { Button } from "../components/ui/button";
import useInputData from "../hooks/useInputData";
import useUpdateNodeCurrent from "../hooks/useUpdateNodeCurrent";
import { download } from "../lib/download";
import { TYPES } from "../lib/types";
import { canvasFile, sendCanvasTransfer } from "../training/transfer";

function TrainingOutput({ id }) {
  const [rows, type, valid] = useInputData(id, [TYPES.DATASET]);
  const [notice, setNotice] = useState("");
  const cancelRef = useRef(null);
  useUpdateNodeCurrent(id, rows);
  useEffect(() => () => cancelRef.current?.(), []);

  function deliver(openWorkbench) {
    try {
      const file = canvasFile(rows);
      if (!openWorkbench) {
        download(file, file.type, file.name);
        setNotice("");
        return;
      }
      cancelRef.current?.();
      setNotice("Waiting for the workbench… Allow pop-ups or download JSONL.");
      cancelRef.current = sendCanvasTransfer(file, (sent) => {
        cancelRef.current = null;
        setNotice(
          sent
            ? "Confirm import in the new tab."
            : "Transfer expired. Try again or download JSONL.",
        );
      });
    } catch (error) {
      setNotice(error.message);
    }
  }

  return (
    <div className="w-[228px] p-2">
      {valid ? (
        <div className="nodrag grid gap-2">
          <Button onClick={() => deliver(true)} data-testid="canvas-send-training">
            Open in Training
          </Button>
          <Button onClick={() => deliver(false)} data-testid="canvas-download-training">
            Download JSONL
          </Button>
          {notice && (
            <p role="status" className="text-silver-darken15">
              {notice}
            </p>
          )}
        </div>
      ) : (
        <div data-testid="canvas-training-need-data">
          {type ? "Requires a dataset of rows." : "← connect dataset…"}
        </div>
      )}
    </div>
  );
}

export default withNodeWrapper(TrainingOutput, { sourceHandle: false });
