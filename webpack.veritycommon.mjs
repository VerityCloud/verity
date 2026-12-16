import { commonConfig } from './webpack.base.mjs'
import CopyWebpackPlugin from 'copy-webpack-plugin';
import path from 'path';

// exported for application sub-projects only
export function frontendConfig(basepath, libpath = undefined) {
  libpath ??= path.dirname(new URL(import.meta.url).pathname);

  // for demo projects directly in the Verity lib repo the path for static src is different
  let staticpath;
  if (libpath === basepath) staticpath = libpath + "/src/";
  else staticpath = libpath;

  const ret = {
    ...commonConfig,
    resolve: {
      // add an alias for @veritycloud/verity;
      // this is to make it work for environments in which the full uncompiled
      // verity source is used rather than js-compiled npm package
      ...commonConfig.resolve,
      alias: {
        ...(commonConfig.resolve?.alias || {}),
        '@veritycloud/verity': libpath
      }
    },
    output: {
      filename: '[name].js',
      path: path.resolve(basepath, './distweb'),
    },
    devServer: {
      static: path.join(basepath, "./distweb"),
      compress: true,
      port: 11984,
    },

  }
  ret.plugins.push(
    new CopyWebpackPlugin({
      patterns: [
        { from: staticpath+'/webui/static/index.html' },
        { from: staticpath+'/webui/static/style.css' },
        { from: staticpath+'/webui/static/frontend.js' },  // alternatively, we could write that in Typescript and make it a second bundle
        { from: staticpath+'/webui/static/manifest.json' },
        { from: staticpath+'/webui/static/serviceWorker.js' },
        { from: libpath+'/img/vera.svg' },
        { from: libpath+'/img/Oxygen480-actions-im-invisible-user.svg', to: 'unknownuser.svg' },
        { from: libpath+'/img/bootstrap.bundle.min.js' },
        { from: libpath+'/img/bootstrap.min.css' },
        { from: libpath+'/img/bootstrap-icons.min.css' },
        { from: libpath+'/img/bootstrap-icons.woff', to: 'fonts/bootstrap-icons.woff' },
      ]
    }),
  );
  return ret;
};
