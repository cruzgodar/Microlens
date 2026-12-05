{
	"variables": {
		"openxr_dir": "<(module_root_dir)/../build/openxr/install"
	},
	"targets": [
		{
			"target_name": "microlens_xr",
			"sources": [
				"src/addon.mm",
				"src/xr_session.mm",
				"src/input.mm",
				"src/surface_blit.mm",
				"src/page_view.mm",
				"src/swipe.mm",
				"src/rubberband.mm",
				"src/test_input.mm"
			],
			"include_dirs": [
				"<!(node -p \"require('node-addon-api').include_dir\")",
				"<(openxr_dir)/include"
			],
			"defines": [
				"NAPI_VERSION=9",
				"NAPI_CPP_EXCEPTIONS",
				"XR_USE_GRAPHICS_API_METAL",
				"XR_USE_TIMESPEC"
			],
			"libraries": [
				"<(openxr_dir)/lib/libopenxr_loader.dylib",
				"-framework AppKit",
				"-framework Foundation",
				"-framework IOSurface",
				"-framework Metal",
				"-framework QuartzCore"
			],
			"xcode_settings": {
				"CLANG_ENABLE_OBJC_ARC": "YES",
				"CLANG_CXX_LANGUAGE_STANDARD": "c++20",
				"GCC_ENABLE_CPP_EXCEPTIONS": "YES",
				"OTHER_CPLUSPLUSFLAGS": [
					"-Wno-missing-field-initializers"
				],
				"OTHER_LDFLAGS": [
					"-Wl,-rpath,@loader_path"
				]
			},
			"copies": [
				{
					"destination": "<(PRODUCT_DIR)",
					"files": ["<(openxr_dir)/lib/libopenxr_loader.dylib"]
				}
			],
			"target_conditions": [
				[
					"OS==\"mac\"",
					{
						"xcode_settings": {
							"MACOSX_DEPLOYMENT_TARGET": "14.2"
						}
					}
				]
			]
		}
	]
}
