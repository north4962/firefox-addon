// web-ext の設定（build / lint / run / sign 共通）
// .xpi に含めないファイル（ドットファイルは web-ext が既定で除外する）
export default {
  ignoreFiles: ["test", "CLAUDE.md", "README.md", "web-ext-config.mjs"],
};
